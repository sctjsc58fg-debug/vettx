import { FastifyRequest, FastifyReply } from 'fastify';
import { OrderService } from '../services/order.service.js';
import type { CreateOrderInput, UpdateOrderStatusInput, OrderQueryInput } from '../validators/order.js';

export class OrderController {
  constructor(private orderService: OrderService) {}

  create = async (request: FastifyRequest<{ Body: CreateOrderInput }>, reply: FastifyReply) => {
    const order = await this.orderService.create(request.user!.id, request.body);
    return reply.status(201).send({ success: true, data: order });
  };

  updateStatus = async (request: FastifyRequest<{ Params: { id: string }; Body: UpdateOrderStatusInput }>, reply: FastifyReply) => {
    const order = await this.orderService.updateStatus(request.params.id, request.user!, request.body);
    return reply.send({ success: true, data: order });
  };

  list = async (request: FastifyRequest<{ Querystring: OrderQueryInput }>, reply: FastifyReply) => {
    const q = request.query;
    const result = await this.orderService.list(request.user!, q.page, q.limit, q.status, q.role);
    return reply.send({ success: true, ...result });
  };

  getById = async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const order = await this.orderService.getById(request.params.id, request.user!);
    return reply.send({ success: true, data: order });
  };
}
