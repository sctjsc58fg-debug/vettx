import { FastifyRequest, FastifyReply } from 'fastify';
import { MessageService } from '../services/message.service.js';
import type { CreateConversationInput, SendMessageInput } from '../validators/message.js';
import { paginationSchema } from '../utils/pagination.js';
import type { PaginationInput } from '../utils/pagination.js';

export class MessageController {
  constructor(private messageService: MessageService) {}

  createConversation = async (request: FastifyRequest<{ Body: CreateConversationInput }>, reply: FastifyReply) => {
    const conv = await this.messageService.createConversation(request.user!, request.body);
    return reply.status(201).send({ success: true, data: conv });
  };

  sendMessage = async (request: FastifyRequest<{ Params: { id: string }; Body: SendMessageInput }>, reply: FastifyReply) => {
    const msg = await this.messageService.sendMessage(request.params.id, request.user!, { content: request.body.content });
    return reply.status(201).send({ success: true, data: msg });
  };

  getMessages = async (request: FastifyRequest<{ Params: { id: string }; Querystring: PaginationInput }>, reply: FastifyReply) => {
    const { page, limit } = paginationSchema.parse(request.query);
    const result = await this.messageService.getMessages(request.params.id, request.user!, page, limit);
    return reply.send({ success: true, ...result });
  };

  markRead = async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    await this.messageService.markAsRead(request.params.id, request.user!);
    return reply.send({ success: true, data: { message: 'Marked as read' } });
  };

  listConversations = async (request: FastifyRequest<{ Querystring: PaginationInput }>, reply: FastifyReply) => {
    const { page, limit } = paginationSchema.parse(request.query);
    const result = await this.messageService.listConversations(request.user!.id, page, limit);
    return reply.send({ success: true, ...result });
  };
}
