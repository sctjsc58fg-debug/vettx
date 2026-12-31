import { z } from 'zod';
import { Role } from '@prisma/client';
import { paginationSchema, noControlChars } from '../utils/pagination.js';

/** Query-string booleans arrive as strings; coerce strictly. */
const booleanQuery = z
  .union([z.boolean(), z.enum(['true', 'false'])])
  .transform((v) => v === true || v === 'true');

export const updateUserRoleSchema = z.object({ role: z.nativeEnum(Role), totpCode: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit authenticator code').optional() }).strict();

export const banUserSchema = z
  .object({
    reason: z.string().trim().min(3).max(500),
    durationDays: z.coerce.number().int().min(1).max(3650).optional(),
  })
  .strict();

export const createCategorySchema = z
  .object({
    name: z.string().trim().min(2).max(100),
    slug: z
      .string()
      .trim()
      .min(2)
      .max(100)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Slug must be lowercase alphanumeric with hyphens')
      .optional(),
    description: noControlChars.trim().max(500).optional(),
    parentId: z.string().cuid().optional(),
  })
  .strict();

export const updateCategorySchema = createCategorySchema.partial().strict();

export const reportActionSchema = z
  .object({
    status: z.enum(['REVIEWED', 'RESOLVED', 'DISMISSED']),
    resolution: z.string().trim().max(1000).optional(),
  })
  .strict();

export const userQuerySchema = paginationSchema
  .extend({
    role: z.nativeEnum(Role).optional(),
    isBanned: booleanQuery.optional(),
    q: z.string().trim().max(100).optional(),
  })
  .strict();

export const reportQuerySchema = paginationSchema
  .extend({ status: z.enum(['PENDING', 'REVIEWED', 'RESOLVED', 'DISMISSED']).optional() })
  .strict();

export type CreateCategoryInput = z.infer<typeof createCategorySchema>;
export type UpdateCategoryInput = z.infer<typeof updateCategorySchema>;

export type BanUserInput = z.infer<typeof banUserSchema>;
export type ReportActionInput = z.infer<typeof reportActionSchema>;
export type UpdateUserRoleInput = z.infer<typeof updateUserRoleSchema>;
export type UserQueryInput = z.infer<typeof userQuerySchema>;
export type ReportQueryInput = z.infer<typeof reportQuerySchema>;
