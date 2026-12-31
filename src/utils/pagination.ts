import { z } from 'zod';

export const paginationSchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();

export type PaginationInput = z.infer<typeof paginationSchema>;
export const cuidParamSchema = z.object({ id: z.string().cuid('Invalid id') }).strict();
export const uuidParamSchema = z.object({ id: z.string().uuid('Invalid id') }).strict();
export const providerParamSchema = z.object({ provider: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, 'Invalid provider') }).strict();
export function hasForbiddenControlChars(value: string): boolean { return /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(value); }
export const noControlChars = z.string().superRefine((v,ctx)=>{ if(hasForbiddenControlChars(v)) ctx.addIssue({code:'custom', message:'Control characters are not allowed'}); });


export function getPagination(page: number, limit: number) {
  const skip = (page - 1) * limit;
  return { skip, take: limit };
}

export function buildPaginatedResponse<T>(data: T[], total: number, page: number, limit: number) {
  const totalPages = total === 0 ? 1 : Math.ceil(total / limit);
  return {
    data,
    meta: {
      total,
      page,
      limit,
      totalPages,
      hasNext: page < totalPages,
      hasPrev: page > 1,
    },
  };
}
