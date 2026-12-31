import { FastifyInstance } from 'fastify';
import { MessageController } from '../controllers/message.controller.js';
import { MessageService } from '../services/message.service.js';
import { validate } from '../middleware/validate.js';
import { authenticate } from '../middleware/auth.js';
import { paginationSchema, cuidParamSchema } from '../utils/pagination.js';
import { createConversationSchema, sendMessageSchema } from '../validators/message.js';
import type { CreateConversationInput, SendMessageInput } from '../validators/message.js';
import type { PaginationInput } from '../utils/pagination.js';

export async function messageRoutes(app: FastifyInstance): Promise<void> {
  const service = new MessageService();
  const controller = new MessageController(service);
  app.addHook('preHandler', authenticate);

  app.get<{ Querystring: PaginationInput }>('/conversations', { preHandler: [validate(paginationSchema, 'query')] }, controller.listConversations);
  app.post<{ Body: CreateConversationInput }>('/conversations', { preHandler: [validate(createConversationSchema)] }, controller.createConversation);
  app.get<{ Params: { id: string }; Querystring: PaginationInput }>('/conversations/:id/messages', { preHandler: [validate(paginationSchema, 'query')] }, controller.getMessages);
  app.post<{ Params: { id: string }; Body: SendMessageInput }>('/conversations/:id/messages', { preHandler: [validate(sendMessageSchema)] }, controller.sendMessage);
  app.post<{ Params: { id: string } }>('/conversations/:id/read', { preHandler: [validate(cuidParamSchema, 'params')] }, controller.markRead);
}
