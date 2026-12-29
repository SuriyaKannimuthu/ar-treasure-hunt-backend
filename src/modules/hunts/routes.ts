import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAdmin } from '../../shared/auth.ts';
import type { Context } from '../../shared/context.ts';
import { id, parse } from '../../shared/validation.ts';
import {
  huntInput,
  huntPatch,
  huntService,
  poiInput,
  poiPatch,
  treasureInput,
  treasurePatch,
} from './service.ts';

const params = z.object({ id });

export function huntRoutes(ctx: Context) {
  const hunts = huntService(ctx);
  return async (app: FastifyInstance) => {
    app.addHook('onRequest', async (req) => requireAdmin(ctx, req));

    app.post('/hunts', async (req, reply) =>
      reply.code(201).send(hunts.create(parse(huntInput, req.body))),
    );
    app.get('/hunts/:id', async (req) => hunts.read(parse(params, req.params).id));
    app.patch('/hunts/:id', async (req) =>
      hunts.update(parse(params, req.params).id, parse(huntPatch, req.body)),
    );
    app.post('/hunts/:id/pois', async (req, reply) =>
      reply
        .code(201)
        .send(hunts.createPoi(parse(params, req.params).id, parse(poiInput, req.body))),
    );
    app.post('/hunts/:id/publish', async (req, reply) =>
      reply.code(201).send(hunts.publish(parse(params, req.params).id)),
    );
    app.patch('/pois/:id', async (req) =>
      hunts.updatePoi(parse(params, req.params).id, parse(poiPatch, req.body)),
    );
    app.post('/pois/:id/treasures', async (req, reply) =>
      reply
        .code(201)
        .send(hunts.createTreasure(parse(params, req.params).id, parse(treasureInput, req.body))),
    );
    app.patch('/treasures/:id', async (req) =>
      hunts.updateTreasure(parse(params, req.params).id, parse(treasurePatch, req.body)),
    );
  };
}
