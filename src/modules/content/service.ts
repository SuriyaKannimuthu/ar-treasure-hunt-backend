import type { Context } from '../../shared/context.ts';
import { AppError, notFound } from '../../shared/errors.ts';
import { isSupported, serializers, supportedVersions } from './serializers.ts';

/** Canonical stored form. Client-facing shapes are derived from it by the serializers. */
export interface Snapshot {
  hunt: { id: string; name: string; description: string };
  pois: {
    id: string;
    name: string;
    latitude: number;
    longitude: number;
    metadata: Record<string, unknown>;
    treasures: {
      id: string;
      name: string;
      points: number;
      clue: string | null;
      metadata: Record<string, unknown>;
    }[];
  }[];
}

/** The live content that check-ins and claims are judged against. */
export function liveContent({ db }: Context, huntId: string) {
  const row = db.get<{ status: string; version: number; snapshot: string }>(
    `SELECT h.status, v.version, v.snapshot FROM hunts h
     JOIN content_versions v ON v.hunt_id = h.id AND v.version = h.current_content_version
     WHERE h.id = ?`,
    huntId,
  );
  if (row?.status !== 'active') {
    throw new AppError(409, 'HUNT_NOT_ACTIVE', 'This hunt is not currently active');
  }
  return { version: row.version, snapshot: JSON.parse(row.snapshot) as Snapshot };
}

export function contentService({ db }: Context) {
  return {
    list(limit: number, offset: number) {
      return db.all(
        `SELECT id, name, description, current_content_version AS contentVersion FROM hunts
         WHERE status = 'active' ORDER BY created_at DESC, id LIMIT ? OFFSET ?`,
        limit,
        offset,
      );
    },

    read(huntId: string, clientVersion: number, contentVersion?: number) {
      if (!isSupported(clientVersion)) {
        throw new AppError(
          400,
          'UNSUPPORTED_CLIENT_VERSION',
          `Client schema version ${clientVersion} is not supported`,
          { supportedVersions },
        );
      }
      const row = db.get<{ version: number; snapshot: string }>(
        `SELECT v.version, v.snapshot FROM hunts h JOIN content_versions v ON v.hunt_id = h.id
         WHERE h.id = ? AND h.status = 'active' AND v.version = COALESCE(?, h.current_content_version)`,
        huntId,
        contentVersion ?? null,
      );
      if (!row) throw notFound('Published hunt content');
      return {
        huntId,
        contentVersion: row.version,
        schemaVersion: clientVersion,
        content: serializers[clientVersion](JSON.parse(row.snapshot) as Snapshot),
      };
    },
  };
}
