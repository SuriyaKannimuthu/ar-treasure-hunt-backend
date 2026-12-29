import assert from 'node:assert/strict';
import { renameSync } from 'node:fs';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { ADMIN_KEY, claimedPlayer, startApp } from './helpers.ts';

test('readiness reflects the database while liveness does not', async (t) => {
  const { api, db } = await startApp(t);
  assert.deepEqual((await api('GET', '/health')).json, { status: 'ok' });
  assert.equal((await api('GET', '/ready')).status, 200);
  db.close();
  const res = await api('GET', '/ready');
  assert.equal(res.status, 503);
  assert.deepEqual(res.json.checks, { database: 'unavailable', storage: 'ok' });
  assert.equal((await api('GET', '/health')).status, 200);
});

test('readiness reflects photo storage', async (t) => {
  const { api, env } = await startApp(t);
  renameSync(env.UPLOAD_DIR, `${env.UPLOAD_DIR}-gone`);
  assert.equal((await api('GET', '/ready')).json.checks.storage, 'unavailable');
});

test('metrics count outcomes without leaking IDs', async (t) => {
  const { api } = await startApp(t);
  const { player } = await claimedPlayer(api);
  const { text } = await api('GET', '/metrics');
  assert.match(text, /claims_total\{outcome="accepted"\} 1/);
  assert.match(text, /route="\/api\/players\/:playerId\/check-ins",status="201"\} 1/);
  assert.ok(!text.includes(player.id));
});

test('requests over the limit get 429, but health checks do not', async (t) => {
  const { api } = await startApp(t, { RATE_LIMIT_MAX: '2' });
  await api('GET', '/api/hunts');
  await api('GET', '/api/hunts');
  const res = await api('GET', '/api/hunts');
  assert.equal(res.status, 429);
  assert.equal(res.json.error.code, 'RATE_LIMITED');
  assert.equal((await api('GET', '/health')).status, 200);
});

test('unexpected errors do not leak internals', async (t) => {
  const { api, db } = await startApp(t);
  db.close();
  const res = await api('GET', '/api/hunts');
  assert.equal(res.status, 500);
  assert.equal(res.json.error.message, 'Something went wrong');
  assert.ok(res.json.error.requestId);
  assert.equal((await api('GET', '/nope')).status, 404);
  const malformed = await api('POST', '/api/players', {
    headers: { 'content-type': 'application/json' },
  });
  assert.equal(malformed.status, 400);
});

test('configuration is validated without echoing secrets', () => {
  assert.throws(() => loadConfig({}), /ADMIN_API_KEY/);
  assert.throws(
    () => loadConfig({ ADMIN_API_KEY: ADMIN_KEY, PORT: 'abc' }),
    (err: Error) => /PORT/.test(err.message) && !err.message.includes(ADMIN_KEY),
  );
});
