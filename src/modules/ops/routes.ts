import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import type { Context } from '../../shared/context.ts';

export function opsRoutes({ config, db, metrics }: Context) {
  return async (app: FastifyInstance) => {
    const options = { config: { rateLimit: false }, logLevel: 'warn' } as const;

    app.get('/health', options, async () => ({ status: 'ok' }));

    app.get('/ready', options, async (req, reply) => {
      const checks = { database: 'ok', storage: 'ok' };
      try {
        db.get('SELECT 1 FROM hunts LIMIT 1');
      } catch (err) {
        checks.database = 'unavailable';
        req.log.error({ err }, 'readiness: database unavailable');
      }
      try {
        await access(config.UPLOAD_DIR, constants.R_OK | constants.W_OK);
      } catch (err) {
        checks.storage = 'unavailable';
        req.log.error({ err }, 'readiness: upload storage unavailable');
      }
      const ready = checks.database === 'ok' && checks.storage === 'ok';
      return reply.code(ready ? 200 : 503).send({ status: ready ? 'ready' : 'not_ready', checks });
    });

    if (config.METRICS_ENABLED) {
      app.get('/metrics', options, async (_req, reply) =>
        reply.type(metrics.registry.contentType).send(await metrics.registry.metrics()),
      );
    }
  };
}
