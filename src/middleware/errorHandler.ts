import { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';
import { Prisma } from '@prisma/client';
import { AppError } from '../utils/errors.js';
import { env } from '../config/env.js';

function send(reply: FastifyReply, status: number, code: string, message: string, details?: unknown) {
  return reply.status(status).send({
    success: false,
    error: { code, message, ...(details !== undefined ? { details } : {}) },
  });
}

/**
 * Central error handler. In production it never leaks stack traces,
 * SQL/Prisma internals, or zod internals beyond field names.
 */
export function errorHandler(
  error: FastifyError | AppError | ZodError | Error,
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const statusCode = (error as FastifyError).statusCode;

  // Zod validation failures (preHandler `validate` and controller parsing)
  if (error instanceof ZodError) {
    request.log.warn({ err: error }, 'Validation failed');
    return send(reply, 400, 'VALIDATION_ERROR', 'Validation failed', error.flatten().fieldErrors);
  }

  // Expected domain errors
  if (error instanceof AppError) {
    if (error.statusCode >= 500) request.log.error(error);
    const retryAfter = (error.details as { retryAfterSeconds?: unknown } | undefined)?.retryAfterSeconds;
    if (error.statusCode === 429 && typeof retryAfter === 'number' && retryAfter > 0) {
      reply.header('Retry-After', String(Math.ceil(retryAfter)));
    }
    return send(reply, error.statusCode, error.code ?? 'APP_ERROR', error.message, error.details);
  }

  // Unencodable input (e.g. NUL bytes — Postgres 22021) surfaced as PrismaClientUnknownRequestError: this is caller error, not a server fault. Map to 400 so fuzzed input can never manufacture a 500.
  if (error instanceof Prisma.PrismaClientUnknownRequestError && /22021|invalid byte sequence|control characters/i.test(String((error as {message?:string}).message ?? ''))) {
    request.log.warn({ err: error }, 'Invalid byte sequence rejected');
    return send(reply, 400, 'VALIDATION_ERROR', 'Validation failed');
  }

  // Prisma known request errors: map to safe client messages
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2002') return send(reply, 409, 'CONFLICT', 'Resource already exists');
    if (error.code === 'P2025') return send(reply, 404, 'NOT_FOUND', 'Resource not found');
    if (error.code === 'P2034') return send(reply, 409, 'CONFLICT', 'Concurrent modification conflict - please retry');
    request.log.error(error);
    return send(reply, 500, 'INTERNAL_ERROR', 'Internal server error');
  }

  // Fastify framework errors (400 body parse, 401 JWT, 413, 429 ...)
  if (statusCode && statusCode >= 400 && statusCode < 600) {
    if (statusCode >= 500) request.log.error(error);
    const known: Record<number, { code: string; message: string }> = {
      400: { code: 'BAD_REQUEST', message: 'Bad request' },
      401: { code: 'UNAUTHORIZED', message: 'Unauthorized' },
      403: { code: 'FORBIDDEN', message: 'Forbidden' },
      404: { code: 'NOT_FOUND', message: 'Resource not found' },
      413: { code: 'PAYLOAD_TOO_LARGE', message: 'Payload too large' },
      429: { code: 'RATE_LIMIT', message: 'Too many requests' },
    };
    const mapped = known[statusCode];
    if (mapped) return send(reply, statusCode, mapped.code, mapped.message);
    // Keep 4xx framework messages (they are safe), hide 5xx details.
    return send(reply, statusCode, 'REQUEST_ERROR', statusCode < 500 ? error.message : 'Internal server error');
  }

  // Unexpected
  request.log.error(error);
  const isProd = env.NODE_ENV === 'production';
  return reply.status(500).send({
    success: false,
    error: {
      code: 'INTERNAL_ERROR',
      message: isProd ? 'Internal server error' : error.message,
      ...(!isProd ? { stack: error.stack } : {}),
    },
  });
}
