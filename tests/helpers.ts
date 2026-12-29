import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';

export const ADMIN_KEY = 'test-admin-key-0123456789';
export const PART = 1024;
export const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** Random bytes behind a JPEG signature. */
export const jpeg = (size: number) =>
  Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(size - 4)]);

export function tempEnv(t: TestContext, overrides: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hunt-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return {
    ADMIN_API_KEY: ADMIN_KEY,
    DATABASE_PATH: join(dir, 'hunt.db'),
    UPLOAD_DIR: join(dir, 'uploads'),
    UPLOAD_PART_BYTES: String(PART),
    MAX_UPLOAD_BYTES: '100000',
    RATE_LIMIT_MAX: '100000',
    SHUTDOWN_GRACE_MS: '100',
    LOG_LEVEL: 'silent',
    PORT: '0',
    ...overrides,
  };
}

/** Runs the app on a real socket in this process. */
export async function startApp(t: TestContext, overrides?: Record<string, string>) {
  const env = tempEnv(t, overrides);
  const built = await buildApp(loadConfig(env));
  const url = await built.app.listen({ port: 0, host: '127.0.0.1' });
  t.after(() => built.app.close());
  return { ...built, env, api: client(url), url };
}

/** Runs the real server as a separate OS process. */
export async function spawnServer(t: TestContext, env: Record<string, string>) {
  const child: ChildProcess = spawn(process.execPath, ['src/server.ts'], {
    env: { PATH: process.env.PATH, ...env, LOG_LEVEL: 'info' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  const kill = async (signal: NodeJS.Signals) => {
    child.kill(signal);
    await exited;
  };
  t.after(() => kill('SIGKILL'));
  const url = await new Promise<string>((resolve, reject) => {
    let output = '';
    child.stdout?.on('data', (chunk) => {
      output += chunk;
      const match = /Server listening at (http:\/\/[\d.:]+)/.exec(output);
      if (match?.[1]) resolve(match[1]);
    });
    exited.then(() => reject(new Error(`server exited early: ${output}`)));
  });
  return { url, api: client(url), kill };
}

interface Options {
  token?: string;
  admin?: boolean;
  headers?: Record<string, string>;
  body?: unknown;
}

export function client(base: string) {
  return async (method: string, path: string, { token, admin, headers, body }: Options = {}) => {
    const raw = Buffer.isBuffer(body);
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(token && { authorization: `Bearer ${token}` }),
        ...(admin && { 'x-admin-key': ADMIN_KEY }),
        ...(body !== undefined && {
          'content-type': raw ? 'application/octet-stream' : 'application/json',
        }),
        ...headers,
      },
      ...(body !== undefined && { body: raw ? new Uint8Array(body) : JSON.stringify(body) }),
    });
    const text = await res.text();
    // biome-ignore lint/suspicious/noExplicitAny: tests assert on the shape of responses
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, headers: res.headers, text, json };
  };
}
export type Api = ReturnType<typeof client>;

async function ok(call: ReturnType<Api>) {
  const res = await call;
  assert.ok(res.status < 300, `${res.status}: ${res.text}`);
  return res.json;
}

/** A published hunt with one POI and one treasure per entry in `points`. */
export async function createHunt(api: Api, points = [100]) {
  const hunt = await ok(api('POST', '/api/admin/hunts', { admin: true, body: { name: 'Hunt' } }));
  const poi = await ok(
    api('POST', `/api/admin/hunts/${hunt.id}/pois`, {
      admin: true,
      body: { name: 'Town Hall', latitude: 11.0168, longitude: 76.9558 },
    }),
  );
  const treasureIds: string[] = [];
  for (const value of points) {
    const treasure = await ok(
      api('POST', `/api/admin/pois/${poi.id}/treasures`, {
        admin: true,
        body: { name: 'Compass', points: value, clue: 'Look up' },
      }),
    );
    treasureIds.push(treasure.id);
  }
  await ok(api('POST', `/api/admin/hunts/${hunt.id}/publish`, { admin: true }));
  return {
    huntId: hunt.id as string,
    poiId: poi.id as string,
    treasureIds,
    treasureId: treasureIds[0] as string,
  };
}

export async function createPlayer(api: Api, displayName = 'Asha') {
  const player = await ok(api('POST', '/api/players', { body: { displayName } }));
  return { id: player.playerId as string, token: player.token as string };
}
type Player = Awaited<ReturnType<typeof createPlayer>>;

export async function checkIn(api: Api, player: Player, hunt: { huntId: string; poiId: string }) {
  const res = await ok(
    api('POST', `/api/players/${player.id}/check-ins`, {
      token: player.token,
      body: { huntId: hunt.huntId, poiId: hunt.poiId },
    }),
  );
  return res.checkInId as string;
}

export const claim = (
  api: Api,
  player: Player,
  body: { treasureId: string; checkInId: string },
  key: string = randomUUID(),
) => api('POST', '/api/claims', { token: player.token, headers: { 'idempotency-key': key }, body });

/** A player who has claimed a treasure and can therefore upload a photo. */
export async function claimedPlayer(api: Api) {
  const hunt = await createHunt(api);
  const player = await createPlayer(api);
  const checkInId = await checkIn(api, player, hunt);
  const res = await claim(api, player, { treasureId: hunt.treasureId, checkInId });
  assert.equal(res.status, 201);
  return { player, claimId: res.json.claimId as string };
}

export const startUpload = (
  api: Api,
  token: string,
  claimId: string,
  photo: Buffer,
  overrides = {},
) =>
  api('POST', '/api/uploads', {
    token,
    body: {
      claimId,
      filename: 'proof.jpg',
      contentType: 'image/jpeg',
      totalBytes: photo.length,
      sha256: sha(photo),
      ...overrides,
    },
  });

export const part = (photo: Buffer, n: number) => photo.subarray((n - 1) * PART, n * PART);

export const putPart = (api: Api, token: string, uploadId: string, n: number, body: Buffer) =>
  api('PUT', `/api/uploads/${uploadId}/parts/${n}`, { token, body });
