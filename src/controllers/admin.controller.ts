import { FastifyRequest, FastifyReply } from 'fastify';
import { AdminService } from '../services/admin.service.js';
import type { CreateCategoryInput, UpdateCategoryInput, BanUserInput, ReportActionInput, UpdateUserRoleInput, UserQueryInput, ReportQueryInput } from '../validators/admin.js';

export class AdminController {
  constructor(private adminService: AdminService) {}

  listUsers = async (request: FastifyRequest<{ Querystring: UserQueryInput }>, reply: FastifyReply) => {
    const q = request.query;
    const result = await this.adminService.listUsers(q.page, q.limit, { role: q.role, isBanned: q.isBanned, q: q.q });
    return reply.send({ success: true, ...result });
  };

  updateRole = async (request: FastifyRequest<{ Params: { id: string }; Body: UpdateUserRoleInput }>, reply: FastifyReply) => {
    const user = await this.adminService.updateUserRole(request.user!, request.params.id, request.body.role, (request.body as any).totpCode);
    return reply.send({ success: true, data: user });
  };

  banUser = async (request: FastifyRequest<{ Params: { id: string }; Body: BanUserInput }>, reply: FastifyReply) => {
    const user = await this.adminService.banUser(request.params.id, request.body.reason, request.body.durationDays);
    return reply.send({ success: true, data: user });
  };

  unbanUser = async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const user = await this.adminService.unbanUser(request.params.id);
    return reply.send({ success: true, data: user });
  };

  createCategory = async (request: FastifyRequest<{ Body: CreateCategoryInput }>, reply: FastifyReply) => {
    const cat = await this.adminService.createCategory(request.body);
    return reply.status(201).send({ success: true, data: cat });
  };

  updateCategory = async (request: FastifyRequest<{ Params: { id: string }; Body: UpdateCategoryInput }>, reply: FastifyReply) => {
    const cat = await this.adminService.updateCategory(request.params.id, request.body);
    return reply.send({ success: true, data: cat });
  };

  deleteCategory = async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    await this.adminService.deleteCategory(request.params.id);
    return reply.send({ success: true, data: { message: 'Category deleted' } });
  };

  listCategories = async (request: FastifyRequest<{ Querystring: { page: number; limit: number } }>, reply: FastifyReply) => {
    const result = await this.adminService.listCategories(request.query.page, request.query.limit);
    return reply.send({ success: true, ...result });
  };

  listReports = async (request: FastifyRequest<{ Querystring: ReportQueryInput }>, reply: FastifyReply) => {
    const q = request.query;
    const result = await this.adminService.listReports(q.page, q.limit, q.status);
    return reply.send({ success: true, ...result });
  };

  actionReport = async (request: FastifyRequest<{ Params: { id: string }; Body: ReportActionInput }>, reply: FastifyReply) => {
    const user = await this.adminService.actionReport(request.params.id, request.user!, request.body.status as never, request.body.resolution);
    return reply.send({ success: true, data: user });
  };

  softDeleteListing = async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    await this.adminService.softDeleteListing(request.params.id);
    return reply.send({ success: true, data: { message: 'Listing soft-deleted' } });
  };
}