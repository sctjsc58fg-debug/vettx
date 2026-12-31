import { z } from 'zod';
import { paginationSchema, noControlChars } from '../utils/pagination.js';

export const createConversationSchema = z
  .object({
    participantId: z.string().cuid('Invalid participant id'),
    listingId: z.string().cuid().optional(),
    initialMessage: noControlChars.trim().min(1).max(5000).optional(),
  })
  .strict();

export const sendMessageSchema = z
  .object({ content: noControlChars.trim().min(1).max(5000) })
  .strict();

export const conversationQuerySchema = paginationSchema;

export type CreateConversationInput = z.infer<typeof createConversationSchema>;
export type SendMessageInput = z.infer<typeof sendMessageSchema>;
