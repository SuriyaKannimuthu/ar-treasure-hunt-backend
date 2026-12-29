import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Context } from '../../shared/context.ts';
import { notFound } from '../../shared/errors.ts';
import { id, pagination, parse } from '../../shared/validation.ts';

interface Row {
  playerId: string;
  displayName: string;
  points: number;
  claims: number;
}

/** Totals are summed from claims on read, so there is no second copy that could drift. */
export function leaderboardRoutes({ db }: Context) {
  const read = (huntId: string | null, rawQuery: unknown) => {
    const { limit, offset } = parse(pagination, rawQuery);
    const rows = db.all<Row>(
      `SELECT c.player_id AS playerId, p.display_name AS displayName,
              SUM(c.points_awarded) AS points, COUNT(*) AS claims
       FROM claims c JOIN players p ON p.id = c.player_id
       ${huntId === null ? '' : 'WHERE c.hunt_id = ?'}
       GROUP BY c.player_id ORDER BY points DESC, c.player_id ASC LIMIT ? OFFSET ?`,
      ...(huntId === null ? [] : [huntId]),
      limit,
      offset,
    );
    return { entries: rows.map((r, i) => ({ rank: offset + i + 1, ...r })), limit, offset };
  };

  return async (app: FastifyInstance) => {
    app.get('/leaderboards/overall', async (req) => read(null, req.query));
    app.get('/leaderboards/hunts/:huntId', async (req) => {
      const { huntId } = parse(z.object({ huntId: id }), req.params);
      if (!db.get("SELECT 1 FROM hunts WHERE id = ? AND status != 'draft'", huntId)) {
        throw notFound('Hunt');
      }
      return { huntId, ...read(huntId, req.query) };
    });
  };
}
