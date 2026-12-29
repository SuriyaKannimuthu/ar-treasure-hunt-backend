import { z } from 'zod';
import type { Context } from '../../shared/context.ts';
import { AppError, notFound } from '../../shared/errors.ts';
import { newId, now } from '../../shared/ids.ts';
import { latitude, longitude, metadata, name } from '../../shared/validation.ts';
import type { Snapshot } from '../content/service.ts';

const points = z.number().int().min(1).max(1_000_000);
const clue = z.string().max(2000);
const description = z.string().max(4000);
const nonEmpty = (v: object) => Object.keys(v).length > 0;
const EMPTY = 'at least one field is required';

export const huntInput = z.strictObject({ name, description: description.default('') });
export const huntPatch = z
  .strictObject({ name, description, status: z.enum(['active', 'archived']) })
  .partial()
  .refine(nonEmpty, EMPTY);
export const poiInput = z.strictObject({
  name,
  latitude,
  longitude,
  metadata: metadata.default({}),
});
export const poiPatch = z
  .strictObject({ name, latitude, longitude, metadata, active: z.boolean() })
  .partial()
  .refine(nonEmpty, EMPTY);
export const treasureInput = z.strictObject({
  name,
  points,
  clue: clue.optional(),
  metadata: metadata.default({}),
});
export const treasurePatch = z
  .strictObject({ name, points, clue, metadata, active: z.boolean() })
  .partial()
  .refine(nonEmpty, EMPTY);

interface HuntRow {
  id: string;
  name: string;
  description: string;
  status: 'draft' | 'active' | 'archived';
  current_content_version: number;
}
interface PoiRow {
  id: string;
  hunt_id: string;
  name: string;
  latitude: number;
  longitude: number;
  metadata: string;
  active: number;
}
interface TreasureRow {
  id: string;
  poi_id: string;
  name: string;
  points: number;
  clue: string | null;
  metadata: string;
  active: number;
}

const treasureView = (t: TreasureRow) => ({
  id: t.id,
  poiId: t.poi_id,
  name: t.name,
  points: t.points,
  clue: t.clue,
  metadata: JSON.parse(t.metadata) as Record<string, unknown>,
  active: t.active === 1,
});
const poiView = (p: PoiRow) => ({
  id: p.id,
  huntId: p.hunt_id,
  name: p.name,
  latitude: p.latitude,
  longitude: p.longitude,
  metadata: JSON.parse(p.metadata) as Record<string, unknown>,
  active: p.active === 1,
});
const huntView = (h: HuntRow) => ({
  id: h.id,
  name: h.name,
  description: h.description,
  status: h.status,
  contentVersion: h.current_content_version,
});

export function huntService({ db }: Context) {
  const hunt = (id: string): HuntRow => {
    const row = db.get<HuntRow>('SELECT * FROM hunts WHERE id = ?', id);
    if (!row) throw notFound('Hunt');
    return row;
  };
  const poi = (id: string): PoiRow => {
    const row = db.get<PoiRow>('SELECT * FROM pois WHERE id = ?', id);
    if (!row) throw notFound('POI');
    return row;
  };
  const treasure = (id: string): TreasureRow => {
    const row = db.get<TreasureRow>('SELECT * FROM treasures WHERE id = ?', id);
    if (!row) throw notFound('Treasure');
    return row;
  };

  /** Column names come from the strict patch schemas above, never from raw client input. */
  const update = (table: 'hunts' | 'pois' | 'treasures', id: string, patch: object) => {
    const fields = Object.entries(patch).filter(([, v]) => v !== undefined);
    const values = fields.map(([, v]) =>
      typeof v === 'boolean' ? Number(v) : typeof v === 'object' ? JSON.stringify(v) : v,
    );
    const columns = fields.map(([k]) => `${k} = ?`).join(', ');
    db.run(`UPDATE ${table} SET ${columns}, updated_at = ? WHERE id = ?`, ...values, now(), id);
  };

  return {
    create(input: z.output<typeof huntInput>) {
      const id = newId('hunt');
      const at = now();
      db.run(
        'INSERT INTO hunts (id, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
        id,
        input.name,
        input.description,
        at,
        at,
      );
      return huntView(hunt(id));
    },

    /** The editable draft, including inactive items. */
    read(id: string) {
      const view = huntView(hunt(id));
      const pois = db.all<PoiRow>('SELECT * FROM pois WHERE hunt_id = ? ORDER BY rowid', id);
      const treasures = db.all<TreasureRow>(
        `SELECT t.* FROM treasures t JOIN pois p ON p.id = t.poi_id
         WHERE p.hunt_id = ? ORDER BY t.rowid`,
        id,
      );
      return {
        ...view,
        pois: pois.map((p) => ({
          ...poiView(p),
          treasures: treasures.filter((t) => t.poi_id === p.id).map(treasureView),
        })),
      };
    },

    update(id: string, patch: z.output<typeof huntPatch>) {
      return db.transaction(() => {
        const current = hunt(id);
        if (patch.status === 'active' && current.current_content_version === 0) {
          throw new AppError(409, 'HUNT_NOT_PUBLISHED', 'Publish the hunt before activating it');
        }
        update('hunts', id, patch);
        return huntView(hunt(id));
      });
    },

    createPoi(huntId: string, input: z.output<typeof poiInput>) {
      hunt(huntId);
      const id = newId('poi');
      const at = now();
      db.run(
        `INSERT INTO pois (id, hunt_id, name, latitude, longitude, metadata, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        huntId,
        input.name,
        input.latitude,
        input.longitude,
        JSON.stringify(input.metadata),
        at,
        at,
      );
      return poiView(poi(id));
    },

    updatePoi(id: string, patch: z.output<typeof poiPatch>) {
      poi(id);
      update('pois', id, patch);
      return poiView(poi(id));
    },

    createTreasure(poiId: string, input: z.output<typeof treasureInput>) {
      poi(poiId);
      const id = newId('treasure');
      const at = now();
      db.run(
        `INSERT INTO treasures (id, poi_id, name, points, clue, metadata, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        poiId,
        input.name,
        input.points,
        input.clue ?? null,
        JSON.stringify(input.metadata),
        at,
        at,
      );
      return treasureView(treasure(id));
    },

    updateTreasure(id: string, patch: z.output<typeof treasurePatch>) {
      treasure(id);
      update('treasures', id, patch);
      return treasureView(treasure(id));
    },

    /** Freezes the current draft as the next immutable content version. */
    publish(id: string) {
      return db.transaction(() => {
        const current = hunt(id);
        if (current.status === 'archived') {
          throw new AppError(409, 'HUNT_ARCHIVED', 'An archived hunt cannot be published');
        }
        const pois = db.all<PoiRow>(
          'SELECT * FROM pois WHERE hunt_id = ? AND active = 1 ORDER BY rowid',
          id,
        );
        if (pois.length === 0) {
          throw new AppError(422, 'HUNT_EMPTY', 'A hunt needs at least one active POI');
        }
        const treasures = db.all<TreasureRow>(
          `SELECT t.* FROM treasures t JOIN pois p ON p.id = t.poi_id
           WHERE p.hunt_id = ? AND t.active = 1 ORDER BY t.rowid`,
          id,
        );
        const snapshot: Snapshot = {
          hunt: { id, name: current.name, description: current.description },
          pois: pois.map((p) => ({
            id: p.id,
            name: p.name,
            latitude: p.latitude,
            longitude: p.longitude,
            metadata: JSON.parse(p.metadata),
            treasures: treasures
              .filter((t) => t.poi_id === p.id)
              .map((t) => ({
                id: t.id,
                name: t.name,
                points: t.points,
                clue: t.clue,
                metadata: JSON.parse(t.metadata),
              })),
          })),
        };
        const version = current.current_content_version + 1;
        const at = now();
        db.run(
          'INSERT INTO content_versions (hunt_id, version, snapshot, created_at) VALUES (?, ?, ?, ?)',
          id,
          version,
          JSON.stringify(snapshot),
          at,
        );
        db.run(
          "UPDATE hunts SET current_content_version = ?, status = 'active', updated_at = ? WHERE id = ?",
          version,
          at,
          id,
        );
        return { huntId: id, contentVersion: version, publishedAt: at };
      });
    },
  };
}
