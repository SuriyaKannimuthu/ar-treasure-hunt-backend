import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Context } from '../../shared/context.ts';
import { id, pagination, parse } from '../../shared/validation.ts';
import { contentService } from './service.ts';

const params = z.object({ huntId: id });
const query = z.object({
  // Clients that predate the parameter speak version 1.
  clientVersion: z.coerce.number().int().default(1),
  contentVersion: z.coerce.number().int().positive().optional(),
});

export function contentRoutes(ctx: Context) {
  const content = contentService(ctx);
  return async (app: FastifyInstance) => {
    app.get('/hunts', async (req) => {
      const { limit, offset } = parse(pagination, req.query);
      return { hunts: content.list(limit, offset), limit, offset };
    });

    app.get('/hunts/:huntId/content', async (req, reply) => {
      const { clientVersion, contentVersion } = parse(query, req.query);
      const body = content.read(parse(params, req.params).huntId, clientVersion, contentVersion);
      const etag = `"${body.huntId}-${body.contentVersion}-${body.schemaVersion}"`;
      reply.header('etag', etag).header('cache-control', 'no-cache');
      if (req.headers['if-none-match'] === etag) return reply.code(304).send();
      return body;
    });
  };
}
