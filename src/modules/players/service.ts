import type { Context } from '../../shared/context.ts';
import { AppError } from '../../shared/errors.ts';
import { newId, newToken, now, sha256 } from '../../shared/ids.ts';
import { liveContent } from '../content/service.ts';

interface CheckInInput {
  huntId: string;
  poiId: string;
  location?: { latitude: number; longitude: number } | undefined;
}

export function playerService(ctx: Context) {
  const { db } = ctx;
  return {
    /** The token is returned once; only its hash is stored. */
    register(displayName: string) {
      const playerId = newId('player');
      const token = newToken();
      db.run(
        'INSERT INTO players (id, display_name, token_hash, created_at) VALUES (?, ?, ?, ?)',
        playerId,
        displayName,
        sha256(token),
        now(),
      );
      return { playerId, displayName, token };
    },

    /** Check-ins are a visit log and award nothing, so repeats are harmless. */
    checkIn(playerId: string, { huntId, poiId, location }: CheckInInput) {
      return db.transaction(() => {
        const { snapshot } = liveContent(ctx, huntId);
        if (!snapshot.pois.some((p) => p.id === poiId)) {
          throw new AppError(422, 'POI_NOT_IN_HUNT', 'This POI is not part of the published hunt');
        }
        const checkInId = newId('checkin');
        const checkedInAt = now();
        db.run(
          `INSERT INTO check_ins (id, player_id, hunt_id, poi_id, latitude, longitude, checked_in_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          checkInId,
          playerId,
          huntId,
          poiId,
          location?.latitude ?? null,
          location?.longitude ?? null,
          checkedInAt,
        );
        return { checkInId, playerId, huntId, poiId, checkedInAt };
      });
    },
  };
}
