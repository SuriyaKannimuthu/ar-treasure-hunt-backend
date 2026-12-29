import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requirePlayer } from '../../shared/auth.ts';
import type { Context } from '../../shared/context.ts';
import { AppError } from '../../shared/errors.ts';
import { id, latitude, longitude, parse } from '../../shared/validation.ts';
import { playerService } from './service.ts';

const registration = z.strictObject({ displayName: z.string().trim().min(1).max(50) });
const checkInBody = z.strictObject({
  huntId: id,
  poiId: id,
  location: z.strictObject({ latitude, longitude }).optional(),
});

export function playerRoutes(ctx: Context) {
  const players = playerService(ctx);
  return async (app: FastifyInstance) => {
    app.post('/players', async (req, reply) =>
      reply.code(201).send(players.register(parse(registration, req.body).displayName)),
    );

    app.post('/players/:playerId/check-ins', async (req, reply) => {
      const playerId = requirePlayer(ctx, req);
      if (parse(z.object({ playerId: id }), req.params).playerId !== playerId) {
        throw new AppError(403, 'FORBIDDEN', 'Players can only check in as themselves');
      }
      return reply.code(201).send(players.checkIn(playerId, parse(checkInBody, req.body)));
    });
  };
}
