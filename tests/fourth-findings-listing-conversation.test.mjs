// Regression: fourth findings batch.
//  A. Owners must not reactivate SOLD/FLAGGED/ARCHIVED listings via PATCH.
//  B. Listing image URLs must be HTTPS only.
//  C. Private conversations and order discussions:
//       - MODERATOR (staff) may read ONLY disputed conversations/orders;
//       - ADMIN may read anything at any time;
//       - every privileged staff read is audited; staff reads cannot mutate read state.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const listingSvc = read('src/services/listing.service.ts');
const listingVal = read('src/validators/listing.ts');
const messageSvc = read('src/services/message.service.ts');
const discussionSvc = read('src/services/discussion.service.ts');

const updateSlice = listingSvc.slice(listingSvc.indexOf('async update(listingId: string'), listingSvc.indexOf('async softDelete('));
const getConvSlice = messageSvc.slice(messageSvc.indexOf('async getConversation('), messageSvc.indexOf('async getMessages('));
const disputedFn = messageSvc.slice(messageSvc.indexOf('async function disputedOrderId'), messageSvc.indexOf('export class MessageService'));
const markReadSlice = messageSvc.slice(messageSvc.indexOf('async markAsRead('), messageSvc.indexOf('async listConversations('));
const listSlice = discussionSvc.slice(discussionSvc.indexOf('async list(orderId: string, actor: Actor, since?: string)'));

test('listing update: SOLD/FLAGGED/ARCHIVED listings cannot be moved back to DRAFT/ACTIVE', () => {
  assert.ok(updateSlice.includes('if (statusIsPublishable(input.status)) {'), 'explicit status changes are gated');
  const guardIdx = updateSlice.indexOf('if (!statusIsPublishable(listing.status)) {');
  assert.ok(guardIdx > 0, 'current status must be owner-managed (DRAFT/ACTIVE)');
  assert.ok(updateSlice.slice(guardIdx, guardIdx + 400).includes("cannot be reactivated; sold, flagged and archived listings are system-managed"), 'clear rejection');
  assert.ok(updateSlice.indexOf('data.status = input.status;') > guardIdx, 'status is only assigned after the guard');
  // Only status changes are guarded; content edits keep working.
  assert.ok(updateSlice.includes('const { status: _ignoredStatus, ...safe } = input;'), 'status is stripped from generic fields');
});

test('listing image URLs must be absolute HTTPS URLs in create and update', () => {
  assert.ok(listingVal.includes('const httpsImageUrl = z'), 'shared HTTPS image schema');
  assert.ok(listingVal.includes("new URL(value).protocol === 'https:'"), 'protocol must be https:');
  assert.ok(listingVal.includes("message: 'Image URL must use HTTPS'"), 'clear validation message');
  const imagesUses = listingVal.match(/images: z\.array\(httpsImageUrl\)/g) || [];
  assert.equal(imagesUses.length, 2, 'both create and update images use the HTTPS schema');
  assert.ok(!listingVal.includes('z.array(z.string().url().max(2048))'), 'no arbitrary-scheme URL validator left');
});

test('moderators can read only disputed conversations; admins can read any; all staff reads audited', () => {
  assert.ok(disputedFn.length > 50, 'dispute lookup helper present');
  assert.ok(disputedFn.includes("disputes: { some: { status: 'OPEN' } }"), 'only OPEN disputes qualify');
  assert.ok(disputedFn.includes('buyerId: conversation.userAId, sellerId: conversation.userBId') && disputedFn.includes('buyerId: conversation.userBId, sellerId: conversation.userAId'), 'either participant orientation matches');
  assert.ok(disputedFn.includes('conversation.listingId ? { listingId: conversation.listingId } : {}'), 'listing-scoped when the conversation has a listing');
  assert.ok(getConvSlice.includes('if (isParticipant) return conversation;'), 'participants read normally');
  assert.ok(!getConvSlice.includes('isStaff('), 'no blanket staff bypass');
  const adminIdx = getConvSlice.indexOf('if (actor.role === Role.ADMIN) {');
  const modIdx = getConvSlice.indexOf('if (actor.role === Role.MODERATOR) {');
  assert.ok(adminIdx > 0 && modIdx > adminIdx, 'ADMIN branch first, MODERATOR branch second');
  const admin = getConvSlice.slice(adminIdx, modIdx);
  assert.ok(!admin.includes('disputedOrderId') && !admin.includes('ForbiddenError'), 'admin reads any conversation whenever');
  assert.ok(admin.includes("action: 'ADMIN_CONVERSATION_READ'"), 'admin read is audited');
  assert.ok(admin.indexOf('auditLog(prisma') < admin.indexOf('return conversation;'), 'audit row written before data is returned');
  assert.ok(!admin.includes('.catch('), 'audit write is fail-closed (not swallowed)');
  const modEnd = getConvSlice.indexOf("throw new ForbiddenError('Access denied')", modIdx);
  const mod = getConvSlice.slice(modIdx, modEnd);
  assert.ok(mod.includes('const orderId = await disputedOrderId(conversation);'), 'moderator checks the conversation is disputed');
  assert.ok(mod.includes('if (!orderId) throw new ForbiddenError('), 'undisputed conversations denied');
  assert.ok(mod.includes('Moderators may only read conversations that are disputed'));
  assert.ok(mod.includes("action: 'MODERATOR_CONVERSATION_READ'"), 'moderator read is audited');
  assert.ok(mod.indexOf('auditLog(prisma') < mod.indexOf('return conversation;'), 'audit row written before data is returned');
  assert.ok(getConvSlice.trimEnd().endsWith("throw new ForbiddenError('Access denied');\n  }") || getConvSlice.includes("throw new ForbiddenError('Access denied');"), 'everyone else denied');
  // Staff reads cannot mark messages as read.
  assert.ok(markReadSlice.includes("throw new ForbiddenError('Only participants can mark this conversation as read')"), 'staff read is read-only');
  assert.ok(!markReadSlice.includes('this.getConversation('), 'markAsRead no longer grants staff read access');
});

test('order discussions: moderators need an open dispute break-glass, admins read freely, both audited', () => {
  assert.ok(!listSlice.includes('isStaff'), 'no combined staff role bypass');
  const partyIdx = listSlice.indexOf('const isParty =');
  const adminIdx = listSlice.indexOf('if(isAdmin) {');
  const modIdx = listSlice.indexOf('if(isModerator) {');
  assert.ok(partyIdx > 0 && adminIdx > partyIdx && modIdx > adminIdx, 'party -> admin -> moderator -> deny');
  const admin = listSlice.slice(adminIdx, modIdx);
  assert.ok(!admin.includes('dispute.findFirst') && !admin.includes('breakGlassUntil'), 'admin is not bound by dispute/break-glass');
  assert.ok(admin.includes("action:'ADMIN_READ'"), 'admin discussion read is logged');
  assert.ok(admin.indexOf('discussionAccessLog.create') < admin.indexOf('return discussionStore.list'), 'logged before returning messages');
  const mod = listSlice.slice(modIdx, listSlice.indexOf("throw new ForbiddenError('Access denied')", modIdx));
  assert.ok(mod.includes("status:'OPEN'"), 'moderator requires an open dispute');
  assert.ok(mod.includes('disc.breakGlassUntil') && mod.includes('!disc||disc.destroyedAt'), 'break-glass window and live discussion enforced');
  assert.ok(mod.includes("action:'MODERATOR_READ'"), 'moderator read is logged');
  assert.ok(mod.indexOf('discussionAccessLog.create') < mod.indexOf('return discussionStore.list'), 'logged before returning messages');
});
