import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { checkIn, claim, createHunt, createPlayer, startApp } from './helpers.ts';

test('a claim awards points once, however often it is retried', async (t) => {
  const { api } = await startApp(t);
  const hunt = await createHunt(api);
  const player = await createPlayer(api);
  const body = { treasureId: hunt.treasureId, checkInId: await checkIn(api, player, hunt) };
  const key = randomUUID();

  const first = await claim(api, player, body, key);
  assert.equal(first.status, 201);
  assert.equal(first.json.pointsAwarded, 100);

  const retry = await claim(api, player, body, key);
  assert.equal(retry.status, 200);
  assert.equal(retry.headers.get('idempotency-replayed'), 'true');
  assert.deepEqual(retry.json, first.json);

  const otherKey = await claim(api, player, body);
  assert.equal(otherKey.status, 409);
  assert.equal(otherKey.json.error.code, 'ALREADY_CLAIMED');
  assert.equal(otherKey.json.error.details.claim.claimId, first.json.claimId);

  const board = await api('GET', `/api/leaderboards/hunts/${hunt.huntId}`);
  assert.equal(board.json.entries[0].points, 100);

  await api('PATCH', `/api/admin/hunts/${hunt.huntId}`, {
    admin: true,
    body: { status: 'archived' },
  });
  assert.deepEqual((await claim(api, player, body, key)).json, first.json, 'replay after close');
});

test('reusing a key for a different claim is refused', async (t) => {
  const { api } = await startApp(t);
  const hunt = await createHunt(api, [10, 20]);
  const player = await createPlayer(api);
  const checkInId = await checkIn(api, player, hunt);
  const key = randomUUID();
  await claim(api, player, { treasureId: hunt.treasureId, checkInId }, key);
  const res = await claim(
    api,
    player,
    { treasureId: hunt.treasureIds[1] as string, checkInId },
    key,
  );
  assert.equal(res.status, 422);
  assert.equal(res.json.error.code, 'IDEMPOTENCY_KEY_REUSED');
});

test('claims require eligibility and identity', async (t) => {
  const { api } = await startApp(t);
  const hunt = await createHunt(api);
  const otherHunt = await createHunt(api);
  const player = await createPlayer(api);
  const stranger = await createPlayer(api);
  const { treasureId } = hunt;
  const strangersCheckIn = await checkIn(api, stranger, hunt);
  const elsewhere = await checkIn(api, player, otherHunt);

  for (const checkInId of ['nope', strangersCheckIn, elsewhere]) {
    const res = await claim(api, player, { treasureId, checkInId });
    assert.equal(res.json.error.code, 'CHECK_IN_REQUIRED');
  }
  const checkInId = await checkIn(api, player, hunt);
  assert.equal((await claim(api, player, { treasureId: 'nope', checkInId })).status, 404);
  assert.equal(
    (await claim(api, { ...player, token: 'bad' }, { treasureId, checkInId })).status,
    401,
  );
  const noKey = await api('POST', '/api/claims', {
    token: player.token,
    body: { treasureId, checkInId },
  });
  assert.equal(noKey.status, 400);
  const impersonation = { treasureId, checkInId, playerId: stranger.id };
  assert.equal((await claim(api, player, impersonation)).status, 403);

  await api('PATCH', `/api/admin/hunts/${hunt.huntId}`, {
    admin: true,
    body: { status: 'archived' },
  });
  const closed = await claim(api, player, { treasureId, checkInId });
  assert.equal(closed.json.error.code, 'HUNT_NOT_ACTIVE');
  assert.deepEqual((await api('GET', '/api/leaderboards/overall')).json.entries, []);
});

test('points come from the published version, not from unpublished edits', async (t) => {
  const { api } = await startApp(t);
  const hunt = await createHunt(api);
  await api('PATCH', `/api/admin/treasures/${hunt.treasureId}`, {
    admin: true,
    body: { points: 9999 },
  });
  const draft = await api('POST', `/api/admin/pois/${hunt.poiId}/treasures`, {
    admin: true,
    body: { name: 'Unpublished', points: 5 },
  });
  const player = await createPlayer(api);
  const checkInId = await checkIn(api, player, hunt);
  const res = await claim(api, player, { treasureId: hunt.treasureId, checkInId });
  assert.equal(res.json.pointsAwarded, 100);
  assert.equal(res.json.contentVersion, 1);
  assert.equal((await claim(api, player, { treasureId: draft.json.id, checkInId })).status, 404);
});

test('check-ins validate player, hunt and POI', async (t) => {
  const { api, db } = await startApp(t);
  const hunt = await createHunt(api);
  const other = await createHunt(api);
  const player = await createPlayer(api);
  const send = (playerId: string, body: unknown, token = player.token) =>
    api('POST', `/api/players/${playerId}/check-ins`, { token, body });
  const { huntId, poiId } = hunt;

  const location = { latitude: 11, longitude: 76 };
  assert.equal((await send(player.id, { huntId, poiId, location })).status, 201);
  assert.equal(db.get<{ latitude: number }>('SELECT latitude FROM check_ins')?.latitude, 11);
  assert.equal((await send(player.id, { huntId, poiId: other.poiId })).status, 422);
  assert.equal((await send(player.id, { huntId: 'nope', poiId })).status, 409);
  assert.equal((await send('someone_else', { huntId, poiId })).status, 403);
  assert.equal((await send(player.id, { huntId, poiId }, 'bad')).status, 401);
  assert.equal((await send(player.id, { huntId })).status, 400);
});

test('the database itself refuses a second score', async (t) => {
  const { api, db } = await startApp(t);
  const hunt = await createHunt(api);
  const player = await createPlayer(api);
  const checkInId = await checkIn(api, player, hunt);
  await claim(api, player, { treasureId: hunt.treasureId, checkInId });
  const copy = (key: string) =>
    db.run(
      `INSERT INTO claims SELECT 'claim_copy', player_id, hunt_id, treasure_id, check_in_id, ?,
       content_version, points_awarded, created_at FROM claims LIMIT 1`,
      key,
    );
  assert.throws(() => copy('another-key'), /UNIQUE constraint failed: claims.player_id/);
});

test('leaderboards sum per hunt and overall, with stable ties and paging', async (t) => {
  const { api } = await startApp(t);
  const a = await createHunt(api, [100, 50]);
  const b = await createHunt(api, [30]);
  const players = [await createPlayer(api), await createPlayer(api), await createPlayer(api)];
  const [p1, p2, p3] = players as [(typeof players)[0], (typeof players)[0], (typeof players)[0]];
  const take = async (p: typeof p1, hunt: typeof a, index = 0) => {
    const checkInId = await checkIn(api, p, hunt);
    const treasureId = hunt.treasureIds[index] as string;
    assert.equal((await claim(api, p, { treasureId, checkInId })).status, 201);
  };
  await take(p1, a);
  await take(p1, a, 1);
  await take(p2, a);
  await take(p3, a);
  await take(p2, b);

  const tied = [p2.id, p3.id].sort();
  const hunt = (await api('GET', `/api/leaderboards/hunts/${a.huntId}`)).json.entries;
  assert.deepEqual(
    hunt.map((e: { rank: number; playerId: string; points: number }) => [
      e.rank,
      e.playerId,
      e.points,
    ]),
    [
      [1, p1.id, 150],
      [2, tied[0], 100],
      [3, tied[1], 100],
    ],
  );
  const overall = (await api('GET', '/api/leaderboards/overall')).json.entries;
  assert.deepEqual(
    overall.map((e: { points: number }) => e.points),
    [150, 130, 100],
  );
  const page = (await api('GET', '/api/leaderboards/overall?limit=1&offset=1')).json.entries;
  assert.deepEqual(page, [overall[1]]);
  assert.equal((await api('GET', '/api/leaderboards/hunts/nope')).status, 404);
  assert.equal((await api('GET', '/api/leaderboards/overall?limit=0')).status, 400);
});
