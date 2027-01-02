import { FastifyRequest, FastifyReply } from 'fastify';
import { AuthService } from '../services/auth.service.js';
import prisma from '../utils/prisma.js';
import type { RegisterInput, LoginInput, RefreshInput, ForgotPasswordInput, ResetPasswordInput, VerifyEmailInput, ResendVerificationInput, VerifyTotpInput, ConfirmTotpInput, EnrollTotpInput, DisableTotpInput } from '../validators/auth.js';

export class AuthController {
  constructor(private authService: AuthService) {}

  register = async (request: FastifyRequest<{ Body: RegisterInput }>, reply: FastifyReply) => {
    const result = await this.authService.register(request.body);
    return reply.status(201).send({ success: true, data: result });
  };

  login = async (request: FastifyRequest<{ Body: LoginInput }>, reply: FastifyReply) => {
    // Pass the requesting client (IP) so failures only lock this client's login
    // attempts for that account, never the account globally.
    const result = await this.authService.login({ ...request.body, clientIp: request.ip });
    return reply.send({ success: true, data: result });
  };

  refresh = async (request: FastifyRequest<{ Body: RefreshInput }>, reply: FastifyReply) => {
    const result = await this.authService.refresh(request.body.refreshToken);
    return reply.send({ success: true, data: result });
  };

  logout = async (request: FastifyRequest<{ Body: RefreshInput }>, reply: FastifyReply) => {
    await this.authService.logout(request.body.refreshToken);
    return reply.send({ success: true, data: { message: 'Logged out' } });
  };

  forgotPassword = async (request: FastifyRequest<{ Body: ForgotPasswordInput }>, reply: FastifyReply) => {
    const result = await this.authService.forgotPassword(request.body.email);
    return reply.send({ success: true, data: result });
  };

  resetPassword = async (request: FastifyRequest<{ Body: ResetPasswordInput }>, reply: FastifyReply) => {
    const result = await this.authService.resetPassword(request.body);
    return reply.send({ success: true, data: result });
  };

  verifyEmail = async (request: FastifyRequest<{ Body: VerifyEmailInput }>, reply: FastifyReply) => {
    const result = await this.authService.verifyEmail(request.body.token);
    return reply.send({ success: true, data: result });
  };

  resendVerification = async (request: FastifyRequest<{ Body: ResendVerificationInput }>, reply: FastifyReply) => {
    const result = await this.authService.resendVerification(request.body.email);
    return reply.send({ success: true, data: result });
  };

  verifyTotp = async (request: FastifyRequest<{ Body: VerifyTotpInput }>, reply: FastifyReply) => {
    const result = await this.authService.verifyTotpLogin(request.body);
    return reply.send({ success: true, data: result });
  };

  enrollTotp = async (request: FastifyRequest<{ Body: EnrollTotpInput }>, reply: FastifyReply) => {
    const result = await this.authService.startTotpEnrollment(request.user!.id, request.body.password);
    return reply.send({ success: true, data: result });
  };

  confirmTotp = async (request: FastifyRequest<{ Body: ConfirmTotpInput }>, reply: FastifyReply) => {
    const result = await this.authService.confirmTotpEnrollment(request.user!.id, request.body.code, request.body.password);
    return reply.send({ success: true, data: result });
  };

  disableTotp = async (request: FastifyRequest<{ Body: DisableTotpInput }>, reply: FastifyReply) => {
    const result = await this.authService.disableTotp(request.user!.id, request.body.password, request.body.code);
    return reply.send({ success: true, data: result });
  };

  regenerateRecoveryCodes = async (request: FastifyRequest<{ Body: DisableTotpInput }>, reply: FastifyReply) => {
    const result = await this.authService.regenerateRecoveryCodes(request.user!.id, request.body.password, request.body.code);
    return reply.send({ success: true, data: result });
  };

  twoFactorStatus = async (request: FastifyRequest, reply: FastifyReply) => {
    const result = await this.authService.getTwoFactorStatus(request.user!.id);
    return reply.send({ success: true, data: result });
  };
  me = async (request: FastifyRequest, reply: FastifyReply) => {
    const user = await prisma.user.findUnique({
      where: { id: request.user!.id },
      select: {
        id: true, email: true, firstName: true, lastName: true,
        displayName: true, avatarUrl: true, role: true, location: true, createdAt: true, emailVerifiedAt: true, totpEnabledAt: true,
      },
    });
    return reply.send({ success: true, data: user });
  };
}
