import { Prisma, Role } from '@prisma/client';
import prisma from '../utils/prisma.js';
import { NotFoundError, ForbiddenError, ValidationError } from '../utils/errors.js';
import { getPagination, buildPaginatedResponse } from '../utils/pagination.js';
import { auditLog } from '../utils/audit.js';
import type { CreateConversationInput, SendMessageInput } from '../validators/message.js';

const participantSelect = {
  userA: { select: { id: true, displayName: true, avatarUrl: true } },
  userB: { select: { id: true, displayName: true, avatarUrl: true } },
} satisfies Prisma.ConversationInclude;

type Actor = { id: string; role: Role };

/**
 * Return the id of an OPEN dispute on an order between the conversation's two
 * participants (scoped to the conversation's listing when it has one), or null
 * when the conversation is not disputed. Moderators may read private
 * conversations ONLY when this returns an order id.
 */
async function disputedOrderId(conversation: { userAId: string; userBId: string; listingId: string | null }): Promise<string | null> {
  const order = await prisma.order.findFirst({
    where: {
      ...(conversation.listingId ? { listingId: conversation.listingId } : {}),
      OR: [
        { buyerId: conversation.userAId, sellerId: conversation.userBId },
        { buyerId: conversation.userBId, sellerId: conversation.userAId },
      ],
      disputes: { some: { status: 'OPEN' } },
    },
    select: { id: true },
  });
  return order?.id ?? null;
}

export class MessageService {
  async createConversation(actor: Actor, input: CreateConversationInput) {
    if (input.participantId === actor.id) throw new ValidationError('Cannot start conversation with yourself');

    const participant = await prisma.user.findFirst({
      where: { id: input.participantId, deletedAt: null, isBanned: false },
      select: { id: true },
    });
    if (!participant) throw new NotFoundError('User not found');

    if (input.listingId) {
      const listing = await prisma.listing.findFirst({ where: { id: input.listingId, deletedAt: null }, select: { id: true } });
      if (!listing) throw new NotFoundError('Listing not found');
    }

    // Normalised ordering keeps the unique constraint meaningful.
    const [userAId, userBId] = actor.id < input.participantId
      ? [actor.id, input.participantId]
      : [input.participantId, actor.id];

    const existing = await prisma.conversation.findFirst({
      where: { userAId, userBId, listingId: input.listingId ?? null },
      include: { ...participantSelect, messages: { take: 1, orderBy: { createdAt: 'desc' }, select: { id: true, content: true, createdAt: true, isRead: true, senderId: true } } },
    });

    const conversation = existing ?? await prisma.conversation.create({
      data: { userAId, userBId, listingId: input.listingId },
      include: participantSelect,
    });

    if (input.initialMessage) {
      await this.sendMessage(conversation.id, actor, { content: input.initialMessage });
      return this.getConversation(conversation.id, actor);
    }
    return conversation;
  }

  async sendMessage(conversationId: string, actor: Actor, input: SendMessageInput) {
    const conversation = await prisma.conversation.findUnique({
      where: { id: conversationId },
      select: { id: true, userAId: true, userBId: true },
    });
    if (!conversation) throw new NotFoundError('Conversation not found');
    if (conversation.userAId !== actor.id && conversation.userBId !== actor.id) {
      throw new ForbiddenError('You are not a participant of this conversation');
    }

    return prisma.$transaction(async (tx) => {
      const msg = await tx.message.create({
        data: { conversationId, senderId: actor.id, content: input.content },
        include: { sender: { select: { id: true, displayName: true, avatarUrl: true } } },
      });
      await tx.conversation.update({ where: { id: conversationId }, data: { lastMessageAt: new Date() } });
      return msg;
    });
  }

  async getConversation(conversationId: string, actor: Actor) {
    const conversation = await prisma.conversation.findUnique({
      where: { id: conversationId },
      include: participantSelect,
    });
    if (!conversation) throw new NotFoundError('Conversation not found');
    const isParticipant = conversation.userAId === actor.id || conversation.userBId === actor.id;
    if (isParticipant) return conversation;
    // Non-participant staff reads are privileged and ALWAYS audited.
    //  - ADMIN: may read any conversation at any time.
    //  - MODERATOR (staff): may read ONLY conversations tied to an OPEN dispute.
    if (actor.role === Role.ADMIN) {
      await auditLog(prisma, {
        actorId: actor.id,
        actorRole: actor.role,
        action: 'ADMIN_CONVERSATION_READ',
        entityType: 'Conversation',
        entityId: conversation.id,
        details: { listingId: conversation.listingId, participantIds: [conversation.userAId, conversation.userBId] },
      });
      return conversation;
    }
    if (actor.role === Role.MODERATOR) {
      const orderId = await disputedOrderId(conversation);
      if (!orderId) throw new ForbiddenError('Moderators may only read conversations that are disputed');
      await auditLog(prisma, {
        actorId: actor.id,
        actorRole: actor.role,
        action: 'MODERATOR_CONVERSATION_READ',
        entityType: 'Conversation',
        entityId: conversation.id,
        orderId,
        details: { listingId: conversation.listingId, participantIds: [conversation.userAId, conversation.userBId], disputeOrderId: orderId },
      });
      return conversation;
    }
    throw new ForbiddenError('Access denied');
  }

  async getMessages(conversationId: string, actor: Actor, page: number, limit: number) {
    await this.getConversation(conversationId, actor);
    const { skip, take } = getPagination(page, limit);
    const where: Prisma.MessageWhereInput = { conversationId, deletedAt: null };

    const [data, total] = await Promise.all([
      prisma.message.findMany({
        where, skip, take, orderBy: { createdAt: 'desc' },
        include: { sender: { select: { id: true, displayName: true, avatarUrl: true } } },
      }),
      prisma.message.count({ where }),
    ]);
    return buildPaginatedResponse(data, total, page, limit);
  }

  async markAsRead(conversationId: string, actor: Actor) {
    // Only participants may mutate read state; staff reads are read-only.
    const conversation = await prisma.conversation.findUnique({ where: { id: conversationId }, select: { id: true, userAId: true, userBId: true } });
    if (!conversation) throw new NotFoundError('Conversation not found');
    if (conversation.userAId !== actor.id && conversation.userBId !== actor.id) {
      throw new ForbiddenError('Only participants can mark this conversation as read');
    }
    await prisma.message.updateMany({
      where: { conversationId, senderId: { not: actor.id }, isRead: false },
      data: { isRead: true, readAt: new Date() },
    });
    return { success: true };
  }

  async listConversations(actorId: string, page: number, limit: number) {
    const { skip, take } = getPagination(page, limit);
    const where: Prisma.ConversationWhereInput = { OR: [{ userAId: actorId }, { userBId: actorId }] };

    const [data, total] = await Promise.all([
      prisma.conversation.findMany({
        where, skip, take, orderBy: [{ lastMessageAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }],
        include: {
          ...participantSelect,
          messages: { take: 1, orderBy: { createdAt: 'desc' }, select: { id: true, content: true, createdAt: true, isRead: true, senderId: true } },
        },
      }),
      prisma.conversation.count({ where }),
    ]);
    return buildPaginatedResponse(data, total, page, limit);
  }
}
