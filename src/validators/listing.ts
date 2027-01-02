import { z } from 'zod';
import { ListingStatus } from '@prisma/client';
import { paginationSchema, noControlChars } from '../utils/pagination.js';

const money = z.coerce.number().positive('Price must be positive').max(99999999.99);

/** Listing image URLs must be absolute HTTPS URLs (never http/data/javascript/file). */
const httpsImageUrl = z
  .string()
  .trim()
  .url('Invalid image URL')
  .max(2048)
  .refine((value) => {
    try {
      return new URL(value).protocol === 'https:';
    } catch {
      return false;
    }
  }, { message: 'Image URL must use HTTPS' });

/** Users may only create/update listings as DRAFT or ACTIVE. */
const publishableStatus = z.enum([ListingStatus.DRAFT, ListingStatus.ACTIVE]);

export const createListingSchema = z
  .object({
    title: z.string().trim().min(3).max(200),
    description: z.string().trim().min(10).max(10000),
    price: money,
    currency: z.string().trim().toUpperCase().length(3).default('USD'),
    asset: z.enum(['BTC', 'ETH', 'SOL', 'BNB', 'XRP', 'XMR', 'TRX']).default('ETH'),
    minAmount: z.coerce.number().nonnegative().optional(),
    maxAmount: z.coerce.number().positive().optional(),
    categoryId: z.string().cuid('Invalid category id'),
    location: noControlChars.trim().max(200).optional(),
    images: z.array(httpsImageUrl).max(10).default([]),
    status: publishableStatus.default(ListingStatus.DRAFT),
  })
  .strict();

// Zod v4 .partial() keeps inner field defaults, which would silently inject
// status=DRAFT / currency=USD / images=[] into partial PATCH updates. Define the
// update schema explicitly with truly optional fields instead.
export const updateListingSchema = z
  .object({
    title: z.string().trim().min(3).max(200).optional(),
    description: z.string().trim().min(10).max(10000).optional(),
    price: money.optional(),
    currency: z.string().trim().toUpperCase().length(3).optional(),
    asset: z.enum(['BTC', 'ETH', 'SOL', 'BNB', 'XRP', 'XMR', 'TRX']).optional(),
    minAmount: z.coerce.number().nonnegative().optional(),
    maxAmount: z.coerce.number().positive().optional(),
    categoryId: z.string().cuid('Invalid category id').optional(),
    location: noControlChars.trim().max(200).optional(),
    images: z.array(httpsImageUrl).max(10).optional(),
    status: publishableStatus.optional(),
  })
  .strict();

export const listingQuerySchema = paginationSchema
  .extend({
    q: z.string().trim().max(200).optional(),
    categoryId: z.string().cuid().optional(),
    minPrice: z.coerce.number().min(0).optional(),
    maxPrice: z.coerce.number().min(0).optional(),
    minAmount: z.coerce.number().min(0).optional(),
    maxAmount: z.coerce.number().min(0).optional(),
    location: noControlChars.trim().max(200).optional(),
    status: z.nativeEnum(ListingStatus).optional(),
    sellerId: z.string().cuid().optional(),
    sortBy: z.enum(['createdAt', 'price', 'title']).default('createdAt'),
    sortOrder: z.enum(['asc', 'desc']).default('desc'),
  })
  .strict()
  .refine((v) => v.minAmount === undefined || v.maxAmount === undefined || v.minAmount <= v.maxAmount, { message: 'minAmount must be <= maxAmount', path: ['maxAmount'] })
  .refine((v) => v.minPrice === undefined || v.maxPrice === undefined || v.minPrice <= v.maxPrice, {
    message: 'minPrice must be <= maxPrice',
    path: ['maxPrice'],
  });

export type CreateListingInput = z.infer<typeof createListingSchema>;
export type UpdateListingInput = z.infer<typeof updateListingSchema>;
export type ListingQueryInput = z.infer<typeof listingQuerySchema>;