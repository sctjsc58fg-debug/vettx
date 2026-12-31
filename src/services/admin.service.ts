import { Role, ReportStatus, Prisma } from '@prisma/client';
import { decryptTotpSecret, verifyTotpCode } from '../utils/totp.js';
import { ConflictError } from '../utils/errors.js';
import prisma from '../utils/prisma.js';
import { NotFoundError, ValidationError } from '../utils/errors.js';
import { getPagination, buildPaginatedResponse } from '../utils/pagination.js';
import type { CreateCategoryInput, UpdateCategoryInput } from '../validators/admin.js';

type Actor = { id: string; role: Role };

/** Slug helper: lowercase, ASCII, hyphen-separated. Mirrors validator regex. */
export function slugify(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '') // strip accents
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/[\s_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export class AdminService {
  // ---- Users ----

  async listUsers(page: number, limit: number, filters: { role?: Role; isBanned?: boolean; q?: string }) {
    const { skip, take } = getPagination(page, limit);
    const where: Prisma.UserWhereInput = { deletedAt: null };
    if (filters.role) where.role = filters.role;
    if (filters.isBanned !== undefined) where.isBanned = filters.isBanned;
    if (filters.q) {
      where.OR = [
        { email: { contains: filters.q, mode: 'insensitive' } },
        { displayName: { contains: filters.q, mode: 'insensitive' } },
      ];
    }

    const [data, total] = await Promise.all([
      prisma.user.findMany({
        where, skip, take, orderBy: { createdAt: 'desc' },
        select: {
          id: true, email: true, displayName: true, firstName: true, lastName: true,
          role: true, isBanned: true, banReason: true, bannedUntil: true, createdAt: true,
        },
      }),
      prisma.user.count({ where }),
    ]);
    return buildPaginatedResponse(data, total, page, limit);
  }

  /**
   * Role changes: an admin cannot demote themselves, and the last remaining
   * admin can never be demoted (prevents lock-out of the whole system).
   */
  /** Mandatory TOTP step-up for role changes: a stolen admin access token alone must not mint new admins. Fails closed if the admin has not enrolled TOTP; consumes the matched step atomically. */
  private async assertAdminTotpTx(tx: Prisma.TransactionClient, adminId: string, totpCode?: string): Promise<void> {
    const u = await tx.user.findUniqueOrThrow({ where: { id: adminId }, select: { totpEnabledAt: true, totpSecretEnc: true, totpLastStep: true } });
    if (!u.totpEnabledAt || !u.totpSecretEnc) throw new ValidationError('Admin authenticator app (TOTP) must be enabled before changing roles - enable two-factor authentication in your account settings');
    if (!totpCode) throw new ValidationError('A fresh authenticator code is required to change a user role');
    const check = verifyTotpCode(decryptTotpSecret(u.totpSecretEnc), totpCode, u.totpLastStep);
    if (!check.matched || check.step === null) throw new ValidationError('Invalid or previously used authenticator code');
    const consumed = await tx.user.updateMany({ where: { id: adminId, totpLastStep: u.totpLastStep }, data: { totpLastStep: check.step } });
    if (consumed.count === 0) throw new ConflictError('Authenticator code was used concurrently; request a new code');
  }
  async updateUserRole(actor: Actor, userId: string, role: Role, totpCode?: string) {
    const user = await prisma.user.findFirst({ where: { id: userId, deletedAt: null } });
    if (!user) throw new NotFoundError('User not found');
    if (actor.id === userId && role !== Role.ADMIN) {
      throw new ValidationError('You cannot demote yourself');
    }
    if (user.role === Role.ADMIN && role !== Role.ADMIN) {
      const otherAdmins = await prisma.user.count({ where: { role: Role.ADMIN, deletedAt: null, id: { not: userId } } });
      if (otherAdmins === 0) throw new ValidationError('Cannot demote the last admin');
    }
    // Role change should also kill live refresh sessions.
    return prisma.$transaction(async (tx) => {
      await this.assertAdminTotpTx(tx, actor.id, totpCode);
      const updated = await tx.user.update({
        where: { id: userId },
        data: { role },
        select: { id: true, email: true, role: true },
      });
      await tx.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
      return updated;
    });
  }

  async banUser(userId: string, reason: string, durationDays?: number) {
    const user = await prisma.user.findFirst({ where: { id: userId, deletedAt: null } });
    if (!user) throw new NotFoundError('User not found');
    if (user.role === Role.ADMIN) throw new ValidationError('Cannot ban an admin');

    const bannedUntil = durationDays ? new Date(Date.now() + durationDays * 24 * 60 * 60 * 1000) : null;
    return prisma.$transaction(async (tx) => {
      const updated = await tx.user.update({
        where: { id: userId },
        data: { isBanned: true, banReason: reason, bannedUntil },
        select: { id: true, email: true, isBanned: true, banReason: true, bannedUntil: true },
      });
      // Banned users lose all live sessions immediately.
      await tx.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
      return updated;
    });
  }

  async unbanUser(userId: string) {
    const user = await prisma.user.findFirst({ where: { id: userId, deletedAt: null } });
    if (!user) throw new NotFoundError('User not found');
    return prisma.user.update({
      where: { id: userId },
      data: { isBanned: false, banReason: null, bannedUntil: null },
      select: { id: true, email: true, isBanned: true },
    });
  }

  // ---- Categories ----

  async createCategory(input: CreateCategoryInput) {
    if (input.parentId) {
      const parent = await prisma.category.findFirst({ where: { id: input.parentId, deletedAt: null } });
      if (!parent) throw new NotFoundError('Parent category not found');
    }
    const slug = input.slug ?? slugify(input.name);
    if (!slug) throw new ValidationError('Category name produces an empty slug');
    return prisma.category.create({
      data: { name: input.name, slug, description: input.description, parentId: input.parentId },
    });
  }

  async updateCategory(id: string, input: UpdateCategoryInput) {
    const cat = await prisma.category.findFirst({ where: { id, deletedAt: null } });
    if (!cat) throw new NotFoundError('Category not found');
    if (input.parentId !== undefined && input.parentId !== null) {
      if (input.parentId === id) throw new ValidationError('A category cannot be its own parent');
      const parent = await prisma.category.findFirst({ where: { id: input.parentId, deletedAt: null } });
      if (!parent) throw new NotFoundError('Parent category not found');
    }
    const slug = input.slug ?? (input.name ? slugify(input.name) : undefined);
    return prisma.category.update({
      where: { id },
      data: { name: input.name, description: input.description, parentId: input.parentId, slug },
    });
  }

  async deleteCategory(id: string) {
    const cat = await prisma.category.findFirst({ where: { id, deletedAt: null } });
    if (!cat) throw new NotFoundError('Category not found');
    const activeListings = await prisma.listing.count({ where: { categoryId: id, deletedAt: null } });
    if (activeListings > 0) {
      throw new ValidationError('Cannot delete a category that still has listings');
    }
    await prisma.category.update({ where: { id }, data: { deletedAt: new Date() } });
    return { success: true };
  }

  /** Public category list (unauthenticated route): explicit page/limit over
   * categories (same name-ordered set as before, windowed), children capped
   * per category with a childrenTruncated flag — never an unbounded fetch. */
  async listCategories(page: number, limit: number) {
    const { skip, take } = getPagination(page, limit);
    const where: Prisma.CategoryWhereInput = { deletedAt: null };
    const CHILD_CAP = 100;
    const [rows, total] = await Promise.all([
      prisma.category.findMany({
        where, skip, take, orderBy: { name: 'asc' },
        select: {
          id: true, name: true, slug: true, description: true, parentId: true, createdAt: true, updatedAt: true,
          children: { where: { deletedAt: null }, take: CHILD_CAP, orderBy: { name: 'asc' }, select: { id: true, name: true, slug: true } },
        },
      }),
      prisma.category.count({ where }),
    ]);
    const childCounts = rows.length
      ? await prisma.category.groupBy({ by: ['parentId'], where: { parentId: { in: rows.map((r) => r.id) }, deletedAt: null }, _count: { _all: true } })
      : [];
    const countByParent = new Map(childCounts.map((c) => [c.parentId as string, c._count._all]));
    const data = rows.map((r) => ({ ...r, childrenTruncated: (countByParent.get(r.id) ?? r.children.length) > r.children.length }));
    return buildPaginatedResponse(data, total, page, limit);
  }

  // ---- Reports ----

  async listReports(page: number, limit: number, status?: ReportStatus) {
    const { skip, take } = getPagination(page, limit);
    const where: Prisma.ReportWhereInput = status ? { status } : {};
    const [data, total] = await Promise.all([
      prisma.report.findMany({
        where, skip, take, orderBy: { createdAt: 'desc' },
        include: {
          reporter: { select: { id: true, displayName: true, email: true } },
          listing: { select: { id: true, title: true, status: true } },
          resolvedBy: { select: { id: true, displayName: true } },
        },
      }),
      prisma.report.count({ where }),
    ]);
    return buildPaginatedResponse(data, total, page, limit);
  }

  async actionReport(reportId: string, actor: Actor, status: ReportStatus, resolution?: string) {
    const report = await prisma.report.findUnique({ where: { id: reportId } });
    if (!report) throw new NotFoundError('Report not found');
    return prisma.report.update({
      where: { id: reportId },
      data: { status, resolution, resolvedById: actor.id },
    });
  }

  async softDeleteListing(listingId: string) {
    const listing = await prisma.listing.findFirst({ where: { id: listingId, deletedAt: null } });
    if (!listing) throw new NotFoundError('Listing not found');
    await prisma.listing.update({ where: { id: listingId }, data: { deletedAt: new Date(), status: 'ARCHIVED' } });
    return { success: true };
  }
}