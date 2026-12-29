import { z } from 'zod';
import { OrderStatus } from '@prisma/client';
import { paginationSchema } from '../utils/pagination.js';

export const createOrderSchema = z
  .object({
    listingId: z.string().cuid('Invalid listing id'),
    message: z.string().trim().max(1000).optional(),
  })
  .strict();

export const updateOrderStatusSchema = z
  .object({ status: z.nativeEnum(OrderStatus) })
  .strict();

export const orderQuerySchema = paginationSchema
  .extend({
    status: z.nativeEnum(OrderStatus).optional(),
    role: z.enum(['buyer', 'seller']).optional(),
  })
  .strict();

export type CreateOrderInput = z.infer<typeof createOrderSchema>;
export type UpdateOrderStatusInput = z.infer<typeof updateOrderStatusSchema>;
export type OrderQueryInput = z.infer<typeof orderQuerySchema>;
