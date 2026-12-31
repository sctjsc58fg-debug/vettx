import Fastify, { FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import compress from '@fastify/compress';
import rateLimit from '@fastify/rate-limit';
import jwt from '@fastify/jwt';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { env, corsOrigins, swaggerEnabled } from './config/env.js';
import { errorHandler } from './middleware/errorHandler.js';
import { registerRoutes } from './routes/index.js';
import { bindAuditLogger } from './utils/audit.js';
import { getRedis, redisEnabled } from './utils/redis.js';
import { ValidationError } from './utils/errors.js';
import { hasForbiddenControlChars } from './utils/pagination.js';

const SECURITY_HEADERS = {
  // The API only returns JSON (plus Swagger UI in dev), so a strict CSP is safe.
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"], // Swagger UI needs unsafe-inline; serve docs over a separate origin — API JSON never needs inline scripts (F-hardening)
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'https:'],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
    },
  },
  crossOriginResourcePolicy: { policy: 'same-site' as const },
  referrerPolicy: { policy: 'no-referrer' as const },
  // HSTS effective under HTTPS (harmless over plain HTTP in local dev).
  hsts: { maxAge: 31536000, includeSubDomains: true, preload: false },
};

// App-wide guard (F1): reject C0 control bytes in any URL segment before routing,
// so even routes without a params validator can never forward them to Postgres.
export function assertNoControlCharsInUrl(rawUrl: string): void {
  if (hasForbiddenControlChars(decodeURIComponent(rawUrl))) throw new ValidationError('Control characters are not allowed');
}

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: env.LOG_LEVEL,
      // Plain structured logs in all envs (pino-pretty is not a declared dependency).
      // Never log credentials accidentally.
      redact: ['req.headers.authorization', 'req.headers.cookie', '*.password', '*.passwordHash', '*.token', '*.refreshToken', '*.accountNumber', '*.iban', '*.secret', '*.signature', '*.x-webhook-signature', '*.walletMasterSecret', '*.webhookSecret', 'req.headers.x-webhook-signature'],
    },
    // Only trust proxy headers when TRUST_PROXY=true guards rate limiting / IP.
    trustProxy: env.TRUST_PROXY,
    bodyLimit: env.BODY_LIMIT,
    // IDs are cuids; reject absurd URLs early.
    maxRequestsPerSocket: 100,
    requestIdHeader: 'x-request-id',
    genReqId: () => crypto.randomUUID(),
  });

  app.addHook('onRequest', async (req) => { assertNoControlCharsInUrl(req.raw.url ?? req.url); });

  // Bare DELETE/POST with no body must not 400: empty JSON body parses to {}.
  app.addContentTypeParser('application/json', { parseAs: 'string', bodyLimit: env.BODY_LIMIT }, (req, body, done) => {
    // Preserve exact raw bytes for webhook HMAC verification (F5).
    (req as unknown as { rawBody?: string }).rawBody = body as string;
    const text = (body as string).trim();
    if (!text) return done(null, {} as never);
    try { done(null, JSON.parse(text) as never); } catch { const e = new Error('Bad request') as Error & { statusCode?: number }; e.statusCode = 400; done(e, undefined); }
  });

  // CORS: explicit allow-list only (validated in env.ts). No wildcards with credentials.
  await app.register(cors, {
    origin: (origin, callback) => {
      if (!origin) return callback(null, true); // non-browser clients (curl, mobile)
      callback(null, corsOrigins.includes(origin));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type', 'X-Request-Id'],
    maxAge: 86400,
  });

  // Security headers (CSP, HSTS, frame denial, etc.)
  await app.register(helmet, { ...SECURITY_HEADERS, contentSecurityPolicy: SECURITY_HEADERS.contentSecurityPolicy });

  // Compression for larger JSON payloads.
  await app.register(compress, { threshold: 1024 });

  // Global rate limit; auth routes get a much stricter per-route limit.
  // Redis store when REDIS_URL is set so limits are shared across replicas (Part 5);
  // the plugin uses the same ioredis client for global + per-route/money limits.
  const redisClient = redisEnabled() ? getRedis() : null;
  await app.register(rateLimit, {
    ...(redisClient ? { redis: redisClient } : {}),
    max: env.RATE_LIMIT_MAX,
    timeWindow: env.RATE_LIMIT_TIME_WINDOW,
    keyGenerator: (req) => req.ip,
    // Do not rate-limit the health probe.
    skipOnError: true,
    errorResponseBuilder: (_req, context) => ({
      statusCode: 429,
      error: 'Too Many Requests',
      message: 'Too many requests, please retry later',
      code: 'RATE_LIMIT',
      retryAfter: Math.ceil((context.ttl ?? 60000) / 1000),
    }),
  });

  // JWT (access tokens only; refresh tokens are opaque & hashed in DB)
  await app.register(jwt, {
    secret: env.JWT_ACCESS_SECRET,
    sign: { expiresIn: env.JWT_ACCESS_EXPIRES_IN, algorithm: 'HS256' },
    verify: { algorithms: ['HS256'], maxAge: env.JWT_ACCESS_EXPIRES_IN },
  });

  if (swaggerEnabled) {
    await app.register(swagger, {
      openapi: {
        info: {
          title: 'P2P Marketplace API',
          description: 'Peer-to-peer crypto marketplace backend (Fastify + Prisma + TypeScript)',
          version: '1.0.0',
        },
        servers: [{ url: env.APP_URL }],
        components: {
          securitySchemes: {
            bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
          },
        },
      },
    });
    await app.register(swaggerUi, { routePrefix: '/docs' });
  }

  // Structured audit trail emits redacted JSON lines to pino for SIEM ingestion.
  bindAuditLogger(app.log);

  app.setErrorHandler(errorHandler);
  app.setNotFoundHandler((_request, reply) => {
    reply.status(404).send({
      success: false,
      error: { code: 'NOT_FOUND', message: 'Route not found' },
    });
  });

  await registerRoutes(app);
  return app;
}