import { ListingStatus, Prisma, Role } from '@prisma/client';
import prisma from '../utils/prisma.js';
import { NotFoundError, ForbiddenError, ValidationError } from '../utils/errors.js';
import { getPagination, buildPaginatedResponse } from '../utils/pagination.js';
import type { CreateListingInput, UpdateListingInput, ListingQueryInput } from '../validators/listing.js';

const listingInclude = {
  category: { select: { id: true, name: true, slug: true } },
  seller: { select: { id: true, displayName: true, avatarUrl: true } },
} satisfies Prisma.ListingInclude;

type Actor = { id: string; role: Role };

/** Owner may edit/delete. Staff moderator powers are takedown-only: archive/
 * delete another user's listing, never rewrite its title/price/terms. */
function assertCanManage(listing: { sellerId: string }, actor: Actor, action: string): void {
  if (listing.sellerId !== actor.id && actor.role !== Role.ADMIN && actor.role !== Role.MODERATOR) {
    throw new ForbiddenError('You can only ' + action + ' your own listings');
  }
}
function assertStaffContentImmutable(listing: { sellerId: string }, actor: Actor): void {
  if (listing.sellerId !== actor.id) {
    throw new ForbiddenError('Staff may takedown (delete/archive) a listing but may not edit another user\'s listing content, price or terms');
  }
}

export class ListingService {
  /** Normal users may only create DRAFT/ACTIVE listings. FLAGGED/SOLD/ARCHIVED are system-managed. */
  async create(sellerId: string, input: CreateListingInput) {
    const category = await prisma.category.findFirst({ where: { id: input.categoryId, deletedAt: null } });
    if (!category) throw new NotFoundError('Category not found');

    const status = input.status === ListingStatus.ACTIVE || input.status === ListingStatus.DRAFT
      ? input.status
      : ListingStatus.DRAFT;

    return prisma.listing.create({
      data: {
        title: input.title,
        description: input.description,
        price: input.price,
        currency: input.currency,
        asset: input.asset,
        minAmount: input.minAmount,
        maxAmount: input.maxAmount,
        categoryId: input.categoryId,
        location: input.location,
        images: input.images,
        status,
        sellerId,
      },
      include: listingInclude,
    });
  }

  async update(listingId: string, actor: Actor, input: UpdateListingInput) {
    const listing = await prisma.listing.findFirst({ where: { id: listingId, deletedAt: null } });
    if (!listing) throw new NotFoundError('Listing not found');
    assertCanManage(listing, actor, 'edit');
    assertStaffContentImmutable(listing, actor);

    if (input.categoryId) {
      const category = await prisma.category.findFirst({ where: { id: input.categoryId, deletedAt: null } });
      if (!category) throw new NotFoundError('Category not found');
    }

    // Never let clients set system-managed fields via update.
    const { status: _ignoredStatus, ...safe } = input;
    const data: Prisma.ListingUpdateInput = {
      title: safe.title,
      description: safe.description,
      price: safe.price,
      currency: safe.currency,
      ...(safe.categoryId ? { category: { connect: { id: safe.categoryId } } } : {}),
      location: safe.location,
      images: safe.images,
      ...(safe.asset ? { asset: safe.asset } : {}),
      ...(safe.minAmount !== undefined ? { minAmount: safe.minAmount } : {}),
      ...(safe.maxAmount !== undefined ? { maxAmount: safe.maxAmount } : {}),
    };
    // Only owner (or staff) may move DRAFT <-> ACTIVE explicitly, and ONLY
    // from an owner-managed state. SOLD, FLAGGED and ARCHIVED are system-managed:
    // an owner can never reactivate a sold or flagged listing by editing it.
    if (statusIsPublishable(input.status)) {
      if (!statusIsPublishable(listing.status)) {
        throw new ValidationError('Listing with status ' + listing.status + ' cannot be reactivated; sold, flagged and archived listings are system-managed');
      }
      data.status = input.status;
    }

    return prisma.listing.update({ where: { id: listingId }, data, include: listingInclude });
  }

  async softDelete(listingId: string, actor: Actor) {
    const listing = await prisma.listing.findFirst({ where: { id: listingId, deletedAt: null } });
    if (!listing) throw new NotFoundError('Listing not found');
    assertCanManage(listing, actor, 'delete');

    await prisma.listing.update({ where: { id: listingId }, data: { deletedAt: new Date(), status: ListingStatus.ARCHIVED } });
    return { success: true };
  }

  /**
   * Public read: only ACTIVE listings are visible to anonymous callers.
   * Owners/staff may also fetch their DRAFT listings by id.
   */
  async getById(id: string, viewer?: Actor) {
    const listing = await prisma.listing.findFirst({ where: { id, deletedAt: null }, include: listingInclude });
    if (!listing) throw new NotFoundError('Listing not found');
    if (!isVisibleTo(listing, viewer)) throw new NotFoundError('Listing not found');
    return listing;
  }

  async search(query: ListingQueryInput, viewer?: Actor) {
    const { page, limit, q, categoryId, minPrice, maxPrice, location, status, sellerId, sortBy, sortOrder } = query;
    const { skip, take } = getPagination(page, limit);

    const where: Prisma.ListingWhereInput = { deletedAt: null };
    // Public search defaults to ACTIVE. Non-ACTIVE statuses require staff,
    // except a seller browsing their own listings.
    if (status) {
      const allowed = canViewStatus(status, viewer, sellerId);
      if (!allowed) throw new ValidationError('Listing status filter not allowed for this request');
      where.status = status;
    } else if (viewer?.id && sellerId === viewer.id) {
      where.status = { in: [ListingStatus.ACTIVE, ListingStatus.DRAFT] };
    } else {
      where.status = ListingStatus.ACTIVE;
    }

    if (q) {
      where.AND = [
        {
          OR: [
            { title: { contains: q, mode: 'insensitive' } },
            { description: { contains: q, mode: 'insensitive' } },
          ],
        },
      ];
    }
    if (categoryId) where.categoryId = categoryId;
    if (sellerId) where.sellerId = sellerId;
    if (location) where.location = { contains: location, mode: 'insensitive' };
    if (minPrice !== undefined || maxPrice !== undefined) {
      where.price = {
        ...(minPrice !== undefined ? { gte: minPrice } : {}),
        ...(maxPrice !== undefined ? { lte: maxPrice } : {}),
      };
    }

    const orderBy: Prisma.ListingOrderByWithRelationInput = {};
    (orderBy as Record<string, string>)[sortBy] = sortOrder;

    const [data, total] = await Promise.all([
      prisma.listing.findMany({ where, skip, take, orderBy, include: listingInclude }),
      prisma.listing.count({ where }),
    ]);
    return buildPaginatedResponse(data, total, page, limit);
  }

  async markSold(listingId: string, sellerId: string) {
    const listing = await prisma.listing.findFirst({ where: { id: listingId, sellerId, deletedAt: null } });
    if (!listing) throw new NotFoundError('Listing not found');
    if (listing.status === ListingStatus.SOLD) throw new ValidationError('Listing already marked as sold');
    if (listing.status === ListingStatus.ARCHIVED) throw new ValidationError('Listing is archived');

    return prisma.listing.update({
      where: { id: listingId },
      data: { status: ListingStatus.SOLD, soldAt: new Date() },
    });
  }
}

function statusIsPublishable(status?: ListingStatus): boolean {
  return status === ListingStatus.ACTIVE || status === ListingStatus.DRAFT;
}

function isVisibleTo(listing: { status: ListingStatus; sellerId: string }, viewer?: Actor): boolean {
  if (listing.status === ListingStatus.ACTIVE) return true;
  if (!viewer) return false;
  if (listing.sellerId === viewer.id) return true;
  return viewer.role === Role.ADMIN || viewer.role === Role.MODERATOR;
}

function canViewStatus(status: ListingStatus, viewer: Actor | undefined, sellerId?: string): boolean {
  if (status === ListingStatus.ACTIVE) return true;
  if (!viewer) return false;
  if (viewer.role === Role.ADMIN || viewer.role === Role.MODERATOR) return true;
  // Owners may filter their own non-public listings.
  return sellerId === viewer.id && (status === ListingStatus.DRAFT || status === ListingStatus.SOLD);
}