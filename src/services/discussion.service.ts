import prisma from '../utils/prisma.js';
import { NotFoundError, ForbiddenError, ValidationError } from '../utils/errors.js';
import { env } from '../config/env.js';
import { getRedis, redisEnabled } from '../utils/redis.js';
import type { Role } from '@prisma/client';
export interface DiscussionMsg { id: string; senderId: string; content: string; createdAt: string; }
export interface DiscussionMeta { discussionId: string; participants: string[]; messageCount: number; createdAt: string; }
/**
 * EPHEMERAL per-order discussion — DiscussionStore interface.
 * TRADE-OFF (explicit): zero message-content persistence to Postgres without dispute means
 * no abuse evidence / no transcript by default. On DISPUTE, only STRUCTURE
 * (participants, uuid, timestamps) is snapshotted to DB; content lives only in the store
 * (in-memory Map, or Redis when DISCUSSION_STORE=redis / REDIS_URL set) and is destroyed on
 * resolution/completion. Moderators get read-only break-glass ONLY during an OPEN dispute,
 * time-boxed + logged. Bounded: max 500 msgs/order, 2000 chars (validator), TTL in Redis.
 * Redis keys: escrow:disc:{orderId}:meta (hash), escrow:disc:{orderId}:msgs (list, JSON).
 */
export interface DiscussionStore {
  create(orderId: string, buyerId: string, sellerId: string): Promise<string>;
  post(orderId: string, senderId: string, content: string): Promise<DiscussionMsg>;
  list(orderId: string, since?: string): Promise<DiscussionMsg[]>;
  destroy(orderId: string): Promise<void>;
  has(orderId: string): Promise<boolean>;
  snapshotMeta(orderId: string): Promise<DiscussionMeta | null>;
}
const MAX_MSGS = 500;
export class InMemoryDiscussionStore implements DiscussionStore {
  private rooms = new Map<string, { id: string; buyerId: string; sellerId: string; msgs: DiscussionMsg[]; createdAt: string }>();
  async create(orderId: string, buyerId: string, sellerId: string): Promise<string> {
    const existingDb = await prisma.escrowDiscussion.findUnique({ where:{orderId} });
    if(existingDb && !existingDb.destroyedAt) {
      if(!this.rooms.has(orderId)) this.rooms.set(orderId,{id:existingDb.id,buyerId,sellerId,msgs:[],createdAt:existingDb.createdAt.toISOString()});
      return existingDb.id;
    }
    const row = await prisma.escrowDiscussion.upsert({ where:{orderId}, update:{buyerId,sellerId,destroyedAt:null}, create:{orderId,buyerId,sellerId} });
    this.rooms.set(orderId,{id:row.id,buyerId,sellerId,msgs:this.rooms.get(orderId)?.msgs??[],createdAt:row.createdAt.toISOString()});
    return row.id;
  }
  async post(orderId: string, senderId: string, content: string): Promise<DiscussionMsg> {
    const room = this.rooms.get(orderId); if(!room) throw new NotFoundError('Discussion not created for this order');
    if(room.msgs.length>=MAX_MSGS) throw new ValidationError('Discussion message limit reached for this order');
    const msg: DiscussionMsg = { id: crypto.randomUUID(), senderId, content, createdAt: new Date().toISOString() };
    room.msgs.push(msg); return msg;
  }
  async list(orderId: string, since?: string): Promise<DiscussionMsg[]> {
    const room=this.rooms.get(orderId); if(!room) return [];
    return since ? room.msgs.filter(m=>m.createdAt>since) : [...room.msgs];
  }
  async destroy(orderId: string): Promise<void> { this.rooms.delete(orderId); }
  async has(orderId: string): Promise<boolean> { return this.rooms.has(orderId); }
  async snapshotMeta(orderId: string): Promise<DiscussionMeta | null> { const r=this.rooms.get(orderId); if(!r) return null; return { discussionId:r.id, participants:[r.buyerId,r.sellerId], messageCount:r.msgs.length, createdAt:r.createdAt }; }
}

export class RedisDiscussionStore implements DiscussionStore {
  private metaKey = (orderId: string) => `escrow:disc:${orderId}:meta`;
  private msgsKey = (orderId: string) => `escrow:disc:${orderId}:msgs`;
  private client() { const c = getRedis(); if (!c) throw new Error('RedisDiscussionStore requires REDIS_URL'); return c; }
  private async applyTtl(orderId: string): Promise<void> {
    if (env.DISCUSSION_TTL_SEC > 0) {
      const c = this.client();
      await c.expire(this.metaKey(orderId), env.DISCUSSION_TTL_SEC).catch(() => undefined);
      await c.expire(this.msgsKey(orderId), env.DISCUSSION_TTL_SEC).catch(() => undefined);
    }
  }
  async create(orderId: string, buyerId: string, sellerId: string): Promise<string> {
    const c = this.client();
    const existingDb = await prisma.escrowDiscussion.findUnique({ where: { orderId } });
    let id: string; let createdAt: string;
    if (existingDb && !existingDb.destroyedAt) {
      id = existingDb.id; createdAt = existingDb.createdAt.toISOString();
    } else {
      const row = await prisma.escrowDiscussion.upsert({ where: { orderId }, update: { buyerId, sellerId, destroyedAt: null }, create: { orderId, buyerId, sellerId } });
      id = row.id; createdAt = row.createdAt.toISOString();
    }
    // Preserve any existing meta/messages (re-create after restart keeps history within TTL).
    const exists = await c.exists(this.metaKey(orderId));
    if (!exists) {
      await c.hset(this.metaKey(orderId), { id, buyerId, sellerId, createdAt });
    } else {
      await c.hset(this.metaKey(orderId), { id, buyerId, sellerId });
    }
    await this.applyTtl(orderId);
    return id;
  }
  async post(orderId: string, senderId: string, content: string): Promise<DiscussionMsg> {
    const c = this.client();
    const exists = await c.exists(this.metaKey(orderId));
    if (!exists) throw new NotFoundError('Discussion not created for this order');
    const len = await c.llen(this.msgsKey(orderId));
    if (len >= MAX_MSGS) throw new ValidationError('Discussion message limit reached for this order');
    const msg: DiscussionMsg = { id: crypto.randomUUID(), senderId, content, createdAt: new Date().toISOString() };
    await c.rpush(this.msgsKey(orderId), JSON.stringify(msg));
    await this.applyTtl(orderId);
    return msg;
  }
  async list(orderId: string, since?: string): Promise<DiscussionMsg[]> {
    const c = this.client();
    const raw = await c.lrange(this.msgsKey(orderId), 0, -1);
    const msgs = raw.map((s: string) => { try { return JSON.parse(s) as DiscussionMsg; } catch { return null; } }).filter((m: DiscussionMsg | null): m is DiscussionMsg => m !== null);
    return since ? msgs.filter((m) => m.createdAt > since) : msgs;
  }
  async destroy(orderId: string): Promise<void> {
    const c = this.client();
    await c.del(this.metaKey(orderId), this.msgsKey(orderId));
  }
  async has(orderId: string): Promise<boolean> {
    return (await this.client().exists(this.metaKey(orderId))) === 1;
  }
  async snapshotMeta(orderId: string): Promise<DiscussionMeta | null> {
    const c = this.client();
    const meta = await c.hgetall(this.metaKey(orderId));
    if (!meta?.id) return null;
    const count = await c.llen(this.msgsKey(orderId));
    return { discussionId: meta.id, participants: [meta.buyerId, meta.sellerId].filter((v): v is string => Boolean(v)), messageCount: count, createdAt: meta.createdAt ?? new Date().toISOString() };
  }
}

/** Selection: explicit DISCUSSION_STORE wins; otherwise redis when REDIS_URL set, else memory. */
export function createDiscussionStore(): DiscussionStore {
  const mode = env.DISCUSSION_STORE ?? (redisEnabled() ? 'redis' : 'memory');
  return mode === 'redis' ? new RedisDiscussionStore() : new InMemoryDiscussionStore();
}
export const discussionStore: DiscussionStore = createDiscussionStore();
type Actor={id:string;role:Role};
export class DiscussionService {
  async ensureForOrder(orderId: string, actor: Actor) {
    const order = await prisma.order.findUnique({where:{id:orderId}}); if(!order) throw new NotFoundError('Order not found');
    if(actor.id!==order.buyerId && actor.id!==order.sellerId) throw new ForbiddenError('Access denied');
    const id = await discussionStore.create(orderId, order.buyerId, order.sellerId);
    return { discussionId:id, orderId };
  }
  async post(orderId: string, actor: Actor, content: string) {
    const order = await prisma.order.findUnique({where:{id:orderId}}); if(!order) throw new NotFoundError('Order not found');
    if(actor.id!==order.buyerId && actor.id!==order.sellerId) throw new ForbiddenError('Access denied');
    const disc = await prisma.escrowDiscussion.findUnique({where:{orderId}});
    if(!disc||disc.destroyedAt) throw new NotFoundError('Discussion not available');
    if(!(await discussionStore.has(orderId))) await discussionStore.create(orderId, order.buyerId, order.sellerId);
    return discussionStore.post(orderId, actor.id, content);
  }
  async list(orderId: string, actor: Actor, since?: string) {
    const order = await prisma.order.findUnique({where:{id:orderId}}); if(!order) throw new NotFoundError('Order not found');
    const isParty = actor.id===order.buyerId||actor.id===order.sellerId;
    const isAdmin = actor.role==='ADMIN';
    const isModerator = actor.role==='MODERATOR';
    if(isParty) {
      // A staff member reading their OWN order's chat is ordinary party
      // access. Log it too so staff-party reads are auditable after the fact.
      if(isAdmin || isModerator) {
        const discP = await prisma.escrowDiscussion.findUnique({where:{orderId}});
        if(discP && !discP.destroyedAt) await prisma.discussionAccessLog.create({data:{orderId,discussionId:discP.id,moderatorId:actor.id,action:'STAFF_PARTY_READ'}}).catch(()=>undefined);
      }
      return discussionStore.list(orderId, since);
    }
    // ADMIN may read any discussion at any time (every read is audited).
    if(isAdmin) {
      const disc = await prisma.escrowDiscussion.findUnique({where:{orderId}});
      if(!disc) throw new NotFoundError('Discussion not available');
      await prisma.discussionAccessLog.create({data:{orderId,discussionId:disc.id,moderatorId:actor.id,action:'ADMIN_READ'}});
      return discussionStore.list(orderId, since);
    }
    // MODERATOR may read ONLY discussions tied to an OPEN dispute (break-glass), audited.
    if(isModerator) {
      const open = await prisma.dispute.findFirst({where:{orderId,status:'OPEN'}});
      const disc = await prisma.escrowDiscussion.findUnique({where:{orderId}});
      if(!open||!disc||disc.destroyedAt||!disc.breakGlassUntil||disc.breakGlassUntil<new Date()) throw new ForbiddenError('Moderator discussion access requires an open dispute (break-glass)');
      await prisma.discussionAccessLog.create({data:{orderId,discussionId:disc.id,moderatorId:actor.id,action:'MODERATOR_READ'}});
      return discussionStore.list(orderId, since);
    }
    throw new ForbiddenError('Access denied');
  }
  async destroy(orderId: string) {
    await discussionStore.destroy(orderId);
    await prisma.escrowDiscussion.updateMany({where:{orderId},data:{destroyedAt:new Date(),breakGlassUntil:null}});
  }
}
