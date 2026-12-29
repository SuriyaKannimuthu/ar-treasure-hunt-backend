import type { Context } from '../../shared/context.ts';
import { AppError, notFound } from '../../shared/errors.ts';
import { newId, now } from '../../shared/ids.ts';
import { liveContent } from '../content/service.ts';

interface ClaimRow {
  id: string;
  player_id: string;
  hunt_id: string;
  treasure_id: string;
  check_in_id: string;
  content_version: number;
  points_awarded: number;
  created_at: string;
}

const view = (c: ClaimRow) => ({
  claimId: c.id,
  playerId: c.player_id,
  huntId: c.hunt_id,
  treasureId: c.treasure_id,
  checkInId: c.check_in_id,
  contentVersion: c.content_version,
  pointsAwarded: c.points_awarded,
  createdAt: c.created_at,
});

export interface ClaimInput {
  playerId: string;
  treasureId: string;
  checkInId: string;
  idempotencyKey: string;
}

export function claimService(ctx: Context) {
  const { db, metrics } = ctx;

  /**
   * The claim row is the score: leaderboards sum it, so one INSERT awards the points atomically.
   * The IMMEDIATE transaction makes concurrent duplicates wait and then see the first claim; the
   * UNIQUE constraints would still reject a second row if this logic were ever wrong.
   */
  const claim = ({ playerId, treasureId, checkInId, idempotencyKey }: ClaimInput) =>
    db.transaction(() => {
      // Replays come first so a retry gets its original answer even if the hunt has since closed.
      const previous = db.get<ClaimRow>(
        'SELECT * FROM claims WHERE player_id = ? AND idempotency_key = ?',
        playerId,
        idempotencyKey,
      );
      if (previous) {
        if (previous.treasure_id !== treasureId || previous.check_in_id !== checkInId) {
          throw new AppError(
            422,
            'IDEMPOTENCY_KEY_REUSED',
            'This Idempotency-Key was already used for a different claim',
          );
        }
        return { replayed: true, claim: view(previous) };
      }

      const existing = db.get<ClaimRow>(
        'SELECT * FROM claims WHERE player_id = ? AND treasure_id = ?',
        playerId,
        treasureId,
      );
      if (existing) {
        throw new AppError(409, 'ALREADY_CLAIMED', 'You have already claimed this treasure', {
          claim: view(existing),
        });
      }

      const source = db.get<{ hunt_id: string }>(
        'SELECT p.hunt_id FROM treasures t JOIN pois p ON p.id = t.poi_id WHERE t.id = ?',
        treasureId,
      );
      if (!source) throw notFound('Treasure');

      // Points come from what was published, not from unpublished admin edits.
      const { version, snapshot } = liveContent(ctx, source.hunt_id);
      const poi = snapshot.pois.find((p) => p.treasures.some((t) => t.id === treasureId));
      const treasure = poi?.treasures.find((t) => t.id === treasureId);
      if (!poi || !treasure) throw notFound('Treasure');

      const checkIn = db.get(
        'SELECT 1 FROM check_ins WHERE id = ? AND player_id = ? AND poi_id = ?',
        checkInId,
        playerId,
        poi.id,
      );
      if (!checkIn) {
        throw new AppError(422, 'CHECK_IN_REQUIRED', 'Check in at this treasure’s POI first');
      }

      const row: ClaimRow = {
        id: newId('claim'),
        player_id: playerId,
        hunt_id: source.hunt_id,
        treasure_id: treasureId,
        check_in_id: checkInId,
        content_version: version,
        points_awarded: treasure.points,
        created_at: now(),
      };
      db.run(
        `INSERT INTO claims (id, player_id, hunt_id, treasure_id, check_in_id, idempotency_key,
                             content_version, points_awarded, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        row.id,
        row.player_id,
        row.hunt_id,
        row.treasure_id,
        row.check_in_id,
        idempotencyKey,
        row.content_version,
        row.points_awarded,
        row.created_at,
      );
      return { replayed: false, claim: view(row) };
    });

  return {
    claim(input: ClaimInput) {
      try {
        const result = claim(input);
        metrics.claims.inc({ outcome: result.replayed ? 'deduplicated' : 'accepted' });
        return result;
      } catch (err) {
        if (err instanceof AppError) {
          const duplicate = err.code === 'ALREADY_CLAIMED';
          metrics.claims.inc({ outcome: duplicate ? 'deduplicated' : 'rejected' });
        }
        throw err;
      }
    },
  };
}
