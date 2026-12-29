import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Agent, request } from 'node:http';
import { test } from 'node:test';
import {
  type Api,
  checkIn,
  claim,
  claimedPlayer,
  createHunt,
  createPlayer,
  jpeg,
  PART,
  part,
  putPart,
  spawnServer,
  startUpload,
  tempEnv,
} from './helpers.ts';

// SQLite calls are synchronous, so one process can never interleave two claims. Real contention
// needs several processes on one database, which is what these tests use.

test('parallel duplicate claims across three processes score exactly once', async (t) => {
  const env = tempEnv(t);
  const servers = await Promise.all([1, 2, 3].map(() => spawnServer(t, env)));
  const apis = servers.map((s) => s.api);
  const api = apis[0] as Api;
  const hunt = await createHunt(api);
  const player = await createPlayer(api);
  const body = { treasureId: hunt.treasureId, checkInId: await checkIn(api, player, hunt) };

  const sharedKey = randomUUID();
  const responses = await Promise.all(
    Array.from({ length: 90 }, (_, i) =>
      claim(apis[i % 3] as Api, player, body, i % 2 ? sharedKey : randomUUID()),
    ),
  );
  const count = (status: number) => responses.filter((r) => r.status === status).length;
  assert.equal(count(201), 1);
  assert.equal(count(200) + count(409), 89);
  const ids = new Set(responses.map((r) => r.json.claimId ?? r.json.error.details.claim.claimId));
  assert.equal(ids.size, 1, 'every response names the same claim');

  const { entries } = (await api('GET', '/api/leaderboards/overall')).json;
  assert.deepEqual([entries[0].points, entries[0].claims], [100, 1]);
});

test('parallel distinct claims across processes lose no points', async (t) => {
  const env = tempEnv(t);
  const servers = await Promise.all([1, 2, 3].map(() => spawnServer(t, env)));
  const apis = servers.map((s) => s.api);
  const api = apis[0] as Api;
  const points = [1, 2, 4, 8, 16];
  const hunt = await createHunt(api, points);
  const players = await Promise.all(Array.from({ length: 6 }, () => createPlayer(api)));
  const jobs = await Promise.all(
    players.map(async (player) => {
      const checkInId = await checkIn(api, player, hunt);
      return hunt.treasureIds.map((treasureId) => ({ player, body: { treasureId, checkInId } }));
    }),
  );
  const responses = await Promise.all(
    jobs.flat().map((job, i) => claim(apis[i % 3] as Api, job.player, job.body)),
  );
  assert.ok(responses.every((r) => r.status === 201));
  const { entries } = (await api('GET', `/api/leaderboards/hunts/${hunt.huntId}`)).json;
  assert.equal(entries.length, 6);
  assert.ok(entries.every((e: { points: number; claims: number }) => e.points === 31));
});

test('an upload survives the server being killed in the middle of a part', async (t) => {
  const env = tempEnv(t);
  const first = await spawnServer(t, env);
  const { player, claimId } = await claimedPlayer(first.api);
  const photo = jpeg(PART * 3 + 100);
  const { uploadId } = (await startUpload(first.api, player.token, claimId, photo)).json;
  await putPart(first.api, player.token, uploadId, 1, part(photo, 1));

  const req = request(`${first.url}/api/uploads/${uploadId}/parts/2`, {
    method: 'PUT',
    headers: {
      authorization: `Bearer ${player.token}`,
      'content-type': 'application/octet-stream',
      'content-length': PART,
    },
  });
  const dropped = new Promise((resolve) => req.once('error', resolve));
  req.write(part(photo, 2).subarray(0, PART / 2));
  await new Promise((resolve) => setTimeout(resolve, 200));
  await first.kill('SIGKILL');
  await dropped;

  const { api } = await spawnServer(t, env);
  const url = `/api/uploads/${uploadId}`;
  const status = (await api('GET', url, { token: player.token })).json;
  assert.deepEqual([status.receivedParts, status.missingParts], [[1], [2, 3, 4]]);
  assert.equal((await api('GET', `${url}/photo`, { token: player.token })).status, 404);

  for (const n of status.missingParts) {
    const res = await putPart(api, player.token, uploadId, n, part(photo, n));
    assert.equal(res.status, 200);
  }
  const done = await api('POST', `${url}/complete`, { token: player.token });
  assert.equal(done.json.status, 'completed');
});

test('the server shuts down cleanly on SIGTERM and keeps its data', async (t) => {
  const env = tempEnv(t);
  const first = await spawnServer(t, env);
  const { claimId } = await claimedPlayer(first.api);
  await first.kill('SIGTERM');
  const second = await spawnServer(t, env);
  assert.ok(claimId);
  const { entries } = (await second.api('GET', '/api/leaderboards/overall')).json;
  assert.equal(entries[0].points, 100);
});

test('a request in flight at shutdown finishes, and its connection cannot stall exit', async (t) => {
  const server = await spawnServer(t, { ...tempEnv(t), SHUTDOWN_GRACE_MS: '1000' });
  const agent = new Agent({ keepAlive: true });
  t.after(() => agent.destroy());
  const body = JSON.stringify({ displayName: 'Asha' });
  const req = request(`${server.url}/api/players`, {
    method: 'POST',
    agent,
    headers: { 'content-type': 'application/json', 'content-length': body.length },
  });
  const status = new Promise((resolve, reject) => {
    req.once('response', (res) => res.resume().once('end', () => resolve(res.statusCode)));
    req.once('error', reject);
  });
  req.write(body.slice(0, 5));
  await new Promise((resolve) => setTimeout(resolve, 100));
  const started = Date.now();
  const exited = server.kill('SIGTERM');
  await new Promise((resolve) => setTimeout(resolve, 100));
  req.end(body.slice(5));
  assert.equal(await status, 201);
  await exited;
  assert.ok(Date.now() - started < 4000, 'the server exits soon after its grace period');
});
