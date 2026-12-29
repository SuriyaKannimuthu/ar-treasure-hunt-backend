import type { Snapshot } from './service.ts';

/**
 * One serializer per client schema version. A shipped serializer is a contract: never change the
 * type or meaning of what it emits. Breaking changes get a new entry.
 */
export const serializers = {
  /** Flat coordinates; no clues or metadata. */
  1: (s: Snapshot) => ({
    pois: s.pois.map((p) => ({
      id: p.id,
      name: p.name,
      latitude: p.latitude,
      longitude: p.longitude,
      treasures: p.treasures.map((t) => ({ id: t.id, name: t.name, points: t.points })),
    })),
  }),
  /** Breaking change from v1: coordinates moved into `location`. Adds hunt, clue and metadata. */
  2: (s: Snapshot) => ({
    hunt: s.hunt,
    pois: s.pois.map(({ latitude, longitude, ...poi }) => ({
      ...poi,
      location: { latitude, longitude },
    })),
  }),
} as const;

export type SchemaVersion = keyof typeof serializers;
export const supportedVersions = Object.keys(serializers).map(Number);
export const isSupported = (v: number): v is SchemaVersion => supportedVersions.includes(v);
