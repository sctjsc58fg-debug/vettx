import { OrderStatus, ListingStatus, Prisma, Role } from '@prisma/client';
import prisma from '../utils/prisma.js';
import { NotFoundError, ForbiddenError, ValidationError, ConflictError } from '../utils/errors.js';
import { getPagination, buildPaginatedResponse } from '../utils/pagination.js';
import type { CreateOrderInput, UpdateOrderStatusInput } from '../validators/order.js';
import { maskAddress, stripForbiddenStaffFields } from '../utils/staffSerializers.js';
import { orderTermsHash } from '../utils/escrowTerms.js';

/**
 * Attach the hash of the currently proposed escrow terms on an ACCEPTED order
 * that awaits buyer acceptance. The buyer echoes termsHash back to
 * POST /api/escrow/orders/:id/accept-terms; if the seller re-proposes in the
 * meantime the hash changes and the stale acceptance is refused.
 */
function withTermsHash<T extends { status?: any; escrowNetwork?: any; escrowAsset?: any; expectedCryptoAmount?: any; buyerAgreedAt?: any; listing?: { price?: any; currency?: any } | null }>(order: T): T & { termsHash?: string } {
  if (order && order.status === OrderStatus.ACCEPTED && order.escrowNetwork && order.escrowAsset && order.expectedCryptoAmount && !order.buyerAgreedAt) {
    return { ...order, termsHash: orderTermsHash(order, order.listing) };
  }
  return order as T & { termsHash?: string };
}

const orderInclude = {
  listing: { select: { id: true, title: true, price: true, currency: true, images: true, status: true } },
  buyer: { select: { id: true, displayName: true, avatarUrl: true } },
  seller: { select: { id: true, displayName: true, avatarUrl: true } },
} satisfies Prisma.OrderInclude;

type Actor = { id: string; role: Role };
function isStaff(actor: Actor): boolean { return actor.role === Role.ADMIN || actor.role === Role.MODERATOR; }

/**
 * Generic order endpoints (this service). Money-moving transitions are NOT
 * here -- see EscrowService. Pre-escrow lifecycle only:
 *   INTEREST -> ACCEPTED (seller approves) / CANCELLED (either party declines)
 *   ACCEPTED -> CANCELLED (either party declines before escrow setup)
 * COMPLETED / CANCELLED are terminal.
 */
/**
 * Transitions reachable through the generic PATCH /orders/:id/status endpoint.
 * ONLY pre-escrow steps belong here (interest/accept/decline, before any crypto
 * is locked). Every money-moving step -- deposit lock, fiat-sent, release,
 * dispute, completion -- lives exclusively in EscrowService, which posts the
 * matching ledger entries and broadcasts. Allowing those states here (as this
 * table previously did) let a caller mark COMPLETED/CANCELLED with no ledger
 * entry, no broadcast, and no refund: a settlement bypass.
 */
const GENERIC_TRANSITIONS: Record<OrderStatus, Partial<Record<OrderStatus, Array<'buyer' | 'seller' | 'staff'>>>> = {
  INTEREST: {
    ACCEPTED: ['seller', 'staff'],
    CANCELLED: ['buyer', 'seller', 'staff'],
  },
  ACCEPTED: {
    CANCELLED: ['buyer', 'seller', 'staff'],
  },
  AWAITING_PAYMENT_DETAILS: {},
  AWAITING_DEPOSIT: {},
  CRYPTO_LOCKED: {},
  FIAT_SENT: {},
  RELEASED: {},
  DISPUTED: {},
  EXPIRED: {},
  COMPLETED: {},
  CANCELLED: {},
};

/** Human-readable pointer per escrow state, used in the rejection message. */
const ESCROW_STEP_HINT: Partial<Record<OrderStatus, string>> = {
  AWAITING_PAYMENT_DETAILS: 'seller proposes terms via POST /api/escrow/orders/:id/setup, then the buyer accepts via POST /api/escrow/orders/:id/accept-terms',
  AWAITING_DEPOSIT: 'buyer has accepted the escrow terms; the seller funds escrow to the intent deposit address',
  CRYPTO_LOCKED: 'crypto is locked by a verified deposit; the buyer marks fiat sent via POST /api/escrow/orders/:id/fiat-sent',
  FIAT_SENT: 'release happens via POST /api/escrow/orders/:id/confirm-fiat (seller) or auto-release',
  RELEASED: 'completion follows the escrow release broadcast automatically',
  DISPUTED: 'disputes are resolved by staff via POST /api/escrow/disputes/:id/resolve',
  EXPIRED: 'expiry is applied by the background reconciler',
  COMPLETED: 'completion follows the escrow release broadcast automatically',
};

export function assertTransition(from: OrderStatus, to: OrderStatus, actor: Actor, order: { buyerId: string; sellerId: string }): void {
  if (from === to) throw new ValidationError('Order is already ' + to);
  const allowedActors = GENERIC_TRANSITIONS[from]?.[to];
  if (!allowedActors) {
    const hint = ESCROW_STEP_HINT[from];
    throw new ValidationError('Invalid order transition: ' + from + ' -> ' + to + (hint ? '. This endpoint only handles pre-escrow steps (accept/decline); ' + hint : ''));
  }
  const role: 'buyer' | 'seller' | 'staff' =
    order.buyerId === actor.id ? 'buyer' : order.sellerId === actor.id ? 'seller' : isStaff(actor) ? 'staff' : 'buyer';
  const isParticipant = order.buyerId === actor.id || order.sellerId === actor.id || isStaff(actor);
  if (!isParticipant) throw new ForbiddenError('Access denied');
  if (!allowedActors.includes(role)) {
    throw new ForbiddenError('You are not allowed to perform this transition');
  }
}

export class OrderService {
  async create(buyerId: string, input: CreateOrderInput) {
    // Transaction + row state re-check prevents double-spending a listing
    // between two buyers racing each other.
    return prisma.$transaction(async (tx) => {
      const listing = await tx.listing.findFirst({
        where: { id: input.listingId, deletedAt: null, status: ListingStatus.ACTIVE },
      });
      if (!listing) throw new NotFoundError('Listing not available');
      if (listing.sellerId === buyerId) throw new ValidationError('Cannot buy your own listing');

      const existing = await tx.order.findFirst({
        where: { listingId: input.listingId, buyerId, status: { in: [OrderStatus.INTEREST, OrderStatus.ACCEPTED] } },
      });
      if (existing) throw new ValidationError('You already have an open interest on this listing');

      return tx.order.create({
        // Snapshot the listing fiat price NOW (per-unit price in listing.currency).
        // tieredReleaseFee multiplies this by the later-locked crypto amount;
        // without it fee tiers read the crypto amount as USD. Setup re-snapshots
        // (it must not silently keep a stale/null value either).
        data: { listingId: input.listingId, buyerId, sellerId: listing.sellerId, message: input.message, status: OrderStatus.INTEREST, fiatPriceSnapshot: listing.price, fiatCurrency: listing.currency },
        include: orderInclude,
      });
    });
  }

  async updateStatus(orderId: string, actor: Actor, input: UpdateOrderStatusInput) {
    const order = await prisma.order.findUnique({ where: { id: orderId } });
    if (!order) throw new NotFoundError('Order not found');
    assertTransition(order.status, input.status, actor, order);

    return prisma.$transaction(async (tx) => {
      // Optimistic lock: only succeed if status is still what we read.
      const updated = await tx.order.updateMany({
        where: { id: orderId, status: order.status },
        data: {
          status: input.status,
          ...(input.status === OrderStatus.COMPLETED ? { completedAt: new Date() } : {}),
        },
      });
      if (updated.count === 0) throw new ConflictError('Order was modified concurrently - please retry');

      if (input.status === OrderStatus.COMPLETED) {
        // Guard: only flip ACTIVE listings to SOLD (never resurrect archived ones).
        await tx.listing.updateMany({
          where: { id: order.listingId, status: ListingStatus.ACTIVE },
          data: { status: ListingStatus.SOLD, soldAt: new Date() },
        });
      }

      return tx.order.findUniqueOrThrow({ where: { id: orderId }, include: orderInclude });
    });
  }

  async list(admin: Actor, page: number, limit: number, status?: OrderStatus, roleFilter?: 'buyer' | 'seller') {
    const { skip, take } = getPagination(page, limit);
    const where: Prisma.OrderWhereInput = {};
    if (roleFilter === 'buyer') where.buyerId = admin.id;
    else if (roleFilter === 'seller') where.sellerId = admin.id;
    else where.OR = [{ buyerId: admin.id }, { sellerId: admin.id }];
    if (status) where.status = status;

    const [rows, total] = await Promise.all([
      prisma.order.findMany({ where, skip, take, orderBy: { createdAt: 'desc' }, include: orderInclude }),
      prisma.order.count({ where }),
    ]);
    const data = rows.map((o) => withTermsHash(o));
    return buildPaginatedResponse(data, total, page, limit);
  }

  async getById(orderId: string, actor: Actor) {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: {
        listing: { select: { id: true, title: true, description: true, price: true, currency: true, images: true, status: true } },
        buyer: { select: { id: true, displayName: true, avatarUrl: true } },
        seller: { select: { id: true, displayName: true, avatarUrl: true } },
      },
    });
    if (!order) throw new NotFoundError('Order not found');
    const isParticipant = order.buyerId === actor.id || order.sellerId === actor.id;
    if (!isParticipant && !isStaff(actor)) throw new ForbiddenError('Access denied');
    // Staff serializer discipline: a non-party moderator never receives raw
    // payout destinations (same masking as withdrawals/payouts); admins and
    // the parties themselves see the full address. Credential/payment-secret
    // keys are swept for every role as a backstop.
    if (!isParticipant && actor.role !== Role.ADMIN) {
      const { buyerPayoutAddress, ...rest } = order;
      return withTermsHash(stripForbiddenStaffFields({ ...rest, buyerPayoutAddress: null, buyerPayoutAddressMasked: maskAddress(buyerPayoutAddress) }, actor));
    }
    return withTermsHash(stripForbiddenStaffFields(order, actor));
  }
}
