import { randomUUID } from 'node:crypto';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyError } from 'fastify';
import type { Config } from './config.ts';
import { Database } from './db/database.ts';
import { claimRoutes } from './modules/claims/routes.ts';
import { contentRoutes } from './modules/content/routes.ts';
import { huntRoutes } from './modules/hunts/routes.ts';
import { leaderboardRoutes } from './modules/leaderboard/routes.ts';
import { opsRoutes } from './modules/ops/routes.ts';
import { playerRoutes } from './modules/players/routes.ts';
import { uploadRoutes } from './modules/uploads/routes.ts';
import { uploadService } from './modules/uploads/service.ts';
import type { Context } from './shared/context.ts';
import { AppError, isBusy, isDatabaseError } from './shared/errors.ts';
import { createMetrics } from './shared/metrics.ts';

export async function buildApp(config: Config) {
  const db = new Database(config.DATABASE_PATH);
  const migrations = db.migrate();
  const metrics = createMetrics();
  const ctx: Context = { config, db, metrics };
  const uploads = uploadService(ctx);

  const app = Fastify({
    logger: { level: config.LOG_LEVEL },
    genReqId: () => randomUUID(),
    bodyLimit: 64 * 1024,
  });
  if (migrations.length) app.log.info({ migrations }, 'applied migrations');

  app.addHook('onRequest', async (req, reply) => {
    reply.header('x-request-id', req.id);
  });
  app.addHook('onResponse', async (req, reply) => {
    const route = req.routeOptions.url ?? 'unmatched';
    metrics.httpRequests.inc({ method: req.method, route, status: reply.statusCode });
    metrics.httpDuration.observe({ method: req.method, route }, reply.elapsedTime / 1000);
  });

  app.setErrorHandler((err: FastifyError | AppError, req, reply) => {
    const send = (status: number, code: string, message: string, details?: unknown) =>
      reply.code(status).send({ error: { code, message, details, requestId: req.id } });

    if (err instanceof AppError) {
      return send(err.statusCode, err.code, err.message, err.details);
    }
    if (isDatabaseError(err)) {
      metrics.databaseErrors.inc();
      if (isBusy(err)) {
        req.log.warn({ err }, 'database busy');
        reply.header('retry-after', '1');
        return send(503, 'DATABASE_BUSY', 'The service is busy; retry shortly');
      }
    }
    if (err.statusCode && err.statusCode < 500) {
      return send(err.statusCode, err.code ?? 'BAD_REQUEST', err.message);
    }
    req.log.error({ err }, 'unhandled error');
    return send(500, 'INTERNAL_ERROR', 'Something went wrong');
  });
  app.setNotFoundHandler((req, reply) =>
    reply
      .code(404)
      .send({ error: { code: 'NOT_FOUND', message: 'Route not found', requestId: req.id } }),
  );

  await app.register(rateLimit, {
    max: config.RATE_LIMIT_MAX,
    timeWindow: '1 minute',
    errorResponseBuilder: (_req, limit) =>
      new AppError(429, 'RATE_LIMITED', `Too many requests; retry in ${limit.after}`),
  });

  await app.register(opsRoutes(ctx));
  await app.register(huntRoutes(ctx), { prefix: '/api/admin' });
  await app.register(contentRoutes(ctx), { prefix: '/api' });
  await app.register(playerRoutes(ctx), { prefix: '/api' });
  await app.register(claimRoutes(ctx), { prefix: '/api' });
  await app.register(leaderboardRoutes(ctx), { prefix: '/api' });
  await app.register(uploadRoutes(ctx, uploads), { prefix: '/api' });

  const sweep = () =>
    uploads.sweep(app.log).catch((err) => app.log.error({ err }, 'upload cleanup failed'));
  let timer: NodeJS.Timeout | undefined;
  app.addHook('onReady', async () => {
    await sweep();
    timer = setInterval(sweep, 3_600_000).unref();
  });
  app.addHook('preClose', async () => {
    // Fastify closes connections that are idle now. One still serving a request is kept, and once the
    // response ends its keep-alive (72 s) would hold shutdown open, so close what is left.
    setTimeout(() => app.server.closeAllConnections(), config.SHUTDOWN_GRACE_MS).unref();
  });
  app.addHook('onClose', async () => {
    clearInterval(timer);
    db.close();
  });

  return { app, db, uploads };
}
