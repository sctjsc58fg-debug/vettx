import { FastifyInstance } from 'fastify';
import { OrderController } from '../controllers/order.controller.js';
import { OrderService } from '../services/order.service.js';
import { validate } from '../middleware/validate.js';
import { cuidParamSchema } from '../utils/pagination.js';
import { authenticate } from '../middleware/auth.js';
import { createOrderSchema, updateOrderStatusSchema, orderQuerySchema } from '../validators/order.js';
import type { CreateOrderInput, UpdateOrderStatusInput, OrderQueryInput } from '../validators/order.js';

export async function orderRoutes(app: FastifyInstance): Promise<void> {
  const service = new OrderService();
  const controller = new OrderController(service);
  app.addHook('preHandler', authenticate);

  app.post<{ Body: CreateOrderInput }>('/', { preHandler: [validate(createOrderSchema)] }, controller.create);
  app.get<{ Querystring: OrderQueryInput }>('/', { preHandler: [validate(orderQuerySchema, 'query')] }, controller.list);
  app.get<{ Params: { id: string } }>('/:id', { preHandler: [validate(cuidParamSchema, 'params')] }, controller.getById);
  app.patch<{ Params: { id: string }; Body: UpdateOrderStatusInput }>('/:id/status', { preHandler: [validate(cuidParamSchema, 'params'), validate(updateOrderStatusSchema)] }, controller.updateStatus);
}