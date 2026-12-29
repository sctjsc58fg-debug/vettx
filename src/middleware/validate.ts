import { FastifyRequest, FastifyReply } from 'fastify';
import type { ZodTypeAny } from 'zod';

type RequestPart = 'body' | 'query' | 'params';

/**
 * Validates (and cleans/coerces) a request part with Zod and replaces it
 * with the parsed value. Schemas should use `.strict()` so unknown fields
 * (e.g. a smuggled `role` or `status`) are rejected, not silently dropped.
 */
export function validate(schema: ZodTypeAny, part: RequestPart = 'body') {
  return async (request: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    const parsed = schema.parse(request[part]);
    (request as unknown as Record<string, unknown>)[part] = parsed;
  };
}