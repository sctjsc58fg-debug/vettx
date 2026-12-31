import { FastifyInstance } from 'fastify';
import { AuthController } from '../controllers/auth.controller.js';
import { AuthService } from '../services/auth.service.js';
import { validate } from '../middleware/validate.js';
import { authenticate } from '../middleware/auth.js';
import { env } from '../config/env.js';
import { registerSchema, loginSchema, refreshSchema, forgotPasswordSchema, resetPasswordSchema, verifyEmailSchema, resendVerificationSchema, verifyTotpSchema, confirmTotpSchema, disableTotpSchema, enrollTotpSchema } from '../validators/auth.js';
import type { RegisterInput, LoginInput, RefreshInput, ForgotPasswordInput, ResetPasswordInput, VerifyEmailInput, ResendVerificationInput, VerifyTotpInput, ConfirmTotpInput, DisableTotpInput, EnrollTotpInput } from '../validators/auth.js';

/** Stricter limit for credential endpoints (brute-force / enumeration defence). */
const authRateLimit = {
  config: {
    rateLimit: {
      max: env.RATE_LIMIT_AUTH_MAX,
      timeWindow: env.RATE_LIMIT_AUTH_WINDOW,
      keyGenerator: (req: { ip: string }) => req.ip,
    },
  },
};

export async function authRoutes(app: FastifyInstance): Promise<void> {
  const authService = new AuthService(app);
  const controller = new AuthController(authService);

  app.post<{ Body: RegisterInput }>('/register', { ...authRateLimit, preHandler: [validate(registerSchema)] }, controller.register);
  app.post<{ Body: LoginInput }>('/login', { ...authRateLimit, preHandler: [validate(loginSchema)] }, controller.login);
  app.post<{ Body: RefreshInput }>('/refresh', { ...authRateLimit, preHandler: [validate(refreshSchema)] }, controller.refresh);
  app.post<{ Body: RefreshInput }>('/logout', { ...authRateLimit, preHandler: [validate(refreshSchema)] }, controller.logout);
  app.post<{ Body: ForgotPasswordInput }>('/forgot-password', { ...authRateLimit, preHandler: [validate(forgotPasswordSchema)] }, controller.forgotPassword);
  app.post<{ Body: ResetPasswordInput }>('/reset-password', { ...authRateLimit, preHandler: [validate(resetPasswordSchema)] }, controller.resetPassword);
  app.post<{ Body: VerifyEmailInput }>('/verify-email', { ...authRateLimit, preHandler: [validate(verifyEmailSchema)] }, controller.verifyEmail);
  app.post<{ Body: ResendVerificationInput }>('/resend-verification', { ...authRateLimit, preHandler: [validate(resendVerificationSchema)] }, controller.resendVerification);
  app.post<{ Body: VerifyTotpInput }>('/2fa/verify', { ...authRateLimit, preHandler: [validate(verifyTotpSchema)] }, controller.verifyTotp);

  app.get('/2fa/status', { preHandler: [authenticate] }, controller.twoFactorStatus);
  app.post<{ Body: EnrollTotpInput }>('/2fa/enroll', { ...authRateLimit, preHandler: [authenticate, validate(enrollTotpSchema)] }, controller.enrollTotp);
  app.post<{ Body: ConfirmTotpInput }>('/2fa/confirm', { ...authRateLimit, preHandler: [authenticate, validate(confirmTotpSchema)] }, controller.confirmTotp);
  app.post<{ Body: DisableTotpInput }>('/2fa/disable', { ...authRateLimit, preHandler: [authenticate, validate(disableTotpSchema)] }, controller.disableTotp);
  app.post<{ Body: DisableTotpInput }>('/2fa/recovery-codes/regenerate', { ...authRateLimit, preHandler: [authenticate, validate(disableTotpSchema)] }, controller.regenerateRecoveryCodes);
  app.get('/me', { preHandler: [authenticate] }, controller.me);
}
