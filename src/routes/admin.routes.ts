import { FastifyInstance } from 'fastify';
import { Role } from '@prisma/client';
import { AdminController } from '../controllers/admin.controller.js';
import { AdminService } from '../services/admin.service.js';
import { validate } from '../middleware/validate.js';
import { cuidParamSchema, paginationSchema } from '../utils/pagination.js';
import { authenticate, requireRoles } from '../middleware/auth.js';
import { updateUserRoleSchema, banUserSchema, createCategorySchema, updateCategorySchema, reportActionSchema, userQuerySchema, reportQuerySchema } from '../validators/admin.js';
import type { CreateCategoryInput, UpdateCategoryInput, BanUserInput, ReportActionInput, UpdateUserRoleInput, UserQueryInput, ReportQueryInput } from '../validators/admin.js';

export async function adminRoutes(app: FastifyInstance): Promise<void> {
  const service = new AdminService();
  const controller = new AdminController(service);

  app.get<{ Querystring: { page: number; limit: number } }>('/categories', { preHandler: validate(paginationSchema, 'query') }, controller.listCategories);

  app.register(async (adminScope) => {
    adminScope.addHook('preHandler', authenticate);
    adminScope.addHook('preHandler', requireRoles(Role.ADMIN));

    adminScope.get<{ Querystring: UserQueryInput }>('/users', { preHandler: [validate(userQuerySchema, 'query')] }, controller.listUsers);
    adminScope.patch<{ Params: { id: string }; Body: UpdateUserRoleInput }>('/users/:id/role', { preHandler: [validate(updateUserRoleSchema)] }, controller.updateRole);
    adminScope.post<{ Params: { id: string }; Body: BanUserInput }>('/users/:id/ban', { preHandler: [validate(banUserSchema)] }, controller.banUser);
    adminScope.post<{ Params: { id: string } }>('/users/:id/unban', controller.unbanUser);
    adminScope.post<{ Body: CreateCategoryInput }>('/categories', { preHandler: [validate(createCategorySchema)] }, controller.createCategory);
    adminScope.patch<{ Params: { id: string }; Body: UpdateCategoryInput }>('/categories/:id', { preHandler: [validate(updateCategorySchema)] }, controller.updateCategory);
    adminScope.delete<{ Params: { id: string } }>('/categories/:id', controller.deleteCategory);
  });

  app.register(async (modScope) => {
    modScope.addHook('preHandler', authenticate);
    modScope.addHook('preHandler', requireRoles(Role.MODERATOR, Role.ADMIN));

    modScope.get<{ Querystring: ReportQueryInput }>('/reports', { preHandler: [validate(reportQuerySchema, 'query')] }, controller.listReports);
    modScope.patch<{ Params: { id: string }; Body: ReportActionInput }>('/reports/:id', { preHandler: [validate(reportActionSchema)] }, controller.actionReport);
    modScope.delete<{ Params: { id: string } }>('/listings/:id', { preHandler: [validate(cuidParamSchema, 'params')] }, controller.softDeleteListing);
  });
}