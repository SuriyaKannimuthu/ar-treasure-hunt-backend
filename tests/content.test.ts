import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { createHunt, startApp } from './helpers.ts';

/** Frozen copy of what a shipped v1 client parses. Do not edit to make a test pass. */
const v1Client = z.object({
  huntId: z.string(),
  contentVersion: z.number(),
  schemaVersion: z.literal(1),
  content: z.object({
    pois: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        latitude: z.number(),
        longitude: z.number(),
        treasures: z.array(z.object({ id: z.string(), name: z.string(), points: z.number() })),
      }),
    ),
  }),
});

test('an old client can read content published after newer features were used', async (t) => {
  const { api } = await startApp(t);
  const { huntId, poiId, treasureId } = await createHunt(api);
  await api('PATCH', `/api/admin/treasures/${treasureId}`, {
    admin: true,
    body: { points: 250, clue: 'New clue', metadata: { model: 'chest.glb' } },
  });
  await api('PATCH', `/api/admin/pois/${poiId}`, { admin: true, body: { name: 'New Hall' } });
  await api('POST', `/api/admin/hunts/${huntId}/publish`, { admin: true });

  for (const query of ['', '?clientVersion=1']) {
    const res = await api('GET', `/api/hunts/${huntId}/content${query}`);
    const parsed = v1Client.parse(res.json);
    assert.equal(parsed.contentVersion, 2);
    assert.equal(parsed.content.pois[0]?.name, 'New Hall');
    assert.equal(parsed.content.pois[0]?.treasures[0]?.points, 250);
  }

  const v2 = await api('GET', `/api/hunts/${huntId}/content?clientVersion=2`);
  assert.deepEqual(v2.json.content.pois[0].location, { latitude: 11.0168, longitude: 76.9558 });
  assert.equal(v2.json.content.pois[0].treasures[0].clue, 'New clue');
  assert.equal(v1Client.safeParse(v2.json).success, false, 'v2 really is a breaking change');
});

test('unsupported client versions get an explicit error', async (t) => {
  const { api } = await startApp(t);
  const { huntId } = await createHunt(api);
  const res = await api('GET', `/api/hunts/${huntId}/content?clientVersion=99`);
  assert.equal(res.status, 400);
  assert.equal(res.json.error.code, 'UNSUPPORTED_CLIENT_VERSION');
  assert.deepEqual(res.json.error.details.supportedVersions, [1, 2]);
});

test('published versions are immutable and drafts stay private', async (t) => {
  const { api, db } = await startApp(t);
  const { huntId, treasureId } = await createHunt(api);
  const url = `/api/hunts/${huntId}/content`;
  const before = await api('GET', url);

  await api('PATCH', `/api/admin/treasures/${treasureId}`, { admin: true, body: { points: 5 } });
  assert.deepEqual((await api('GET', url)).json, before.json, 'unpublished edits are invisible');

  await api('POST', `/api/admin/hunts/${huntId}/publish`, { admin: true });
  assert.equal((await api('GET', url)).json.contentVersion, 2);
  assert.deepEqual((await api('GET', `${url}?contentVersion=1`)).json, before.json);
  assert.throws(() => db.run("UPDATE content_versions SET snapshot = '{}'"), /immutable/);
  assert.throws(() => db.run('DELETE FROM content_versions'), /immutable/);
});

test('ETag lets a client skip unchanged content', async (t) => {
  const { api } = await startApp(t);
  const { huntId } = await createHunt(api);
  const url = `/api/hunts/${huntId}/content`;
  const etag = (await api('GET', url)).headers.get('etag') as string;
  const headers = { 'if-none-match': etag };
  assert.equal((await api('GET', url, { headers })).status, 304);
  await api('POST', `/api/admin/hunts/${huntId}/publish`, { admin: true });
  assert.equal((await api('GET', url, { headers })).status, 200);
});

test('admin routes need the key and reject bad input', async (t) => {
  const { api } = await startApp(t);
  const body = { name: 'Hunt' };
  assert.equal((await api('POST', '/api/admin/hunts', { body })).status, 401);
  const wrong = { 'x-admin-key': 'wrong-key-wrong-key' };
  assert.equal((await api('POST', '/api/admin/hunts', { body, headers: wrong })).status, 401);

  const send = (method: string, path: string, body?: unknown) =>
    api(method, `/api/admin${path}`, { admin: true, ...(body !== undefined && { body }) });
  const hunt = (await send('POST', '/hunts', body)).json;
  const poi = { name: 'P', latitude: 1, longitude: 2 };
  assert.equal((await send('POST', '/hunts/nope/pois', poi)).status, 404);
  assert.equal(
    (await send('POST', `/hunts/${hunt.id}/pois`, { ...poi, latitude: 91 })).status,
    400,
  );
  assert.equal((await send('PATCH', `/hunts/${hunt.id}`, {})).status, 400);
  assert.equal((await send('PATCH', `/hunts/${hunt.id}`, { id: 'x' })).status, 400);
  assert.equal((await send('PATCH', `/hunts/${hunt.id}`, { status: 'active' })).status, 409);
  assert.equal((await send('POST', `/hunts/${hunt.id}/publish`)).status, 422, 'empty hunt');
  assert.equal((await api('GET', `/api/hunts/${hunt.id}/content`)).status, 404, 'draft');
  assert.deepEqual((await api('GET', '/api/hunts')).json.hunts, []);
});

test('hunts can be updated, items deactivated, and hunts archived', async (t) => {
  const { api } = await startApp(t);
  const { huntId, treasureIds } = await createHunt(api, [10, 20]);
  assert.equal((await api('GET', '/api/hunts')).json.hunts[0].id, huntId);
  await api('PATCH', `/api/admin/treasures/${treasureIds[0]}`, {
    admin: true,
    body: { active: false },
  });
  await api('POST', `/api/admin/hunts/${huntId}/publish`, { admin: true });
  const content = (await api('GET', `/api/hunts/${huntId}/content`)).json.content;
  assert.deepEqual(
    content.pois[0].treasures.map((x: { id: string }) => x.id),
    [treasureIds[1]],
  );
  const draft = (await api('GET', `/api/admin/hunts/${huntId}`, { admin: true })).json;
  assert.equal(draft.pois[0].treasures.length, 2);

  const patch = { admin: true, body: { name: 'Renamed', status: 'archived' } };
  const archived = await api('PATCH', `/api/admin/hunts/${huntId}`, patch);
  assert.equal(archived.json.name, 'Renamed');
  assert.deepEqual((await api('GET', '/api/hunts')).json.hunts, []);
  assert.equal((await api('GET', `/api/hunts/${huntId}/content`)).status, 404);
});
