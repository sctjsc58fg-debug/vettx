import { FastifyRequest, FastifyReply } from 'fastify';
import type { ZodTypeAny } from 'zod';
import { AppError } from '../utils/errors.js';

type RequestPart = 'body' | 'query' | 'params';

/**
 * Validates (and cleans/coerces) a request part with Zod and replaces it
 * with the parsed value. Schemas should use `.strict()` so unknown fields
 * (e.g. a smuggled `role` or `status`) are rejected, not silently dropped.
 */
export function validate(schema: ZodTypeAny, part: RequestPart = 'body') {
  return async (request: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    // Global guard: NUL/control bytes in URL parts can never be valid ids.
    // Reject before parsing so no downstream DB path can see them (F1). Body text fields carry their own noControlChars checks; params/query are covered here.
    if (part !== 'body') {
      const stack: unknown[] = [request[part]];
      while (stack.length) {
        const v = stack.pop();
        if (typeof v === 'string' && /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(v)) throw new AppError(400, 'VALIDATION_ERROR', 'Control characters are not allowed');
        else if (Array.isArray(v)) stack.push(...v);
        else if (v && typeof v === 'object') stack.push(...Object.values(v as Record<string, unknown>));
      }
    }
    const parsed = schema.parse(request[part]);
    (request as unknown as Record<string, unknown>)[part] = parsed;
  };
}