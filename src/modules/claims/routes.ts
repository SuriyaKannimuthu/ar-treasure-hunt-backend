import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requirePlayer } from '../../shared/auth.ts';
import type { Context } from '../../shared/context.ts';
import { AppError } from '../../shared/errors.ts';
import { id, parse } from '../../shared/validation.ts';
import { claimService } from './service.ts';

const headers = z.object({ 'idempotency-key': z.string().min(8).max(200) });
// playerId is optional and only cross-checked; the token decides who is claiming.
const body = z.strictObject({ playerId: id.optional(), treasureId: id, checkInId: id });

export function claimRoutes(ctx: Context) {
  const claims = claimService(ctx);
  return async (app: FastifyInstance) => {
    app.post('/claims', async (req, reply) => {
      const playerId = requirePlayer(ctx, req);
      const input = parse(body, req.body);
      if (input.playerId && input.playerId !== playerId) {
        throw new AppError(403, 'FORBIDDEN', 'Players can only claim for themselves');
      }
      const { replayed, claim } = claims.claim({
        playerId,
        treasureId: input.treasureId,
        checkInId: input.checkInId,
        idempotencyKey: parse(headers, req.headers)['idempotency-key'],
      });
      req.log.info({ claimId: claim.claimId, playerId, replayed }, 'claim processed');
      return reply
        .code(replayed ? 200 : 201)
        .header('idempotency-replayed', String(replayed))
        .send(claim);
    });
  };
}
