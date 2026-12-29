/**
 * Walks the whole player journey against a running server.
 *   ADMIN_API_KEY=... node scripts/smoke.ts [http://127.0.0.1:3000]
 */
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';

const base = process.argv[2] ?? 'http://127.0.0.1:3000';
const admin = { 'x-admin-key': process.env.ADMIN_API_KEY ?? 'local-dev-admin-key' };

async function call(
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: unknown,
) {
  const raw = body instanceof Uint8Array;
  const res = await fetch(base + path, {
    method,
    headers: {
      ...headers,
      ...(body !== undefined && {
        'content-type': raw ? 'application/octet-stream' : 'application/json',
      }),
    },
    ...(body !== undefined && { body: raw ? new Uint8Array(body) : JSON.stringify(body) }),
  });
  const text = await res.text();
  assert.ok(res.ok, `${method} ${path} -> ${res.status} ${text}`);
  console.log(`ok ${res.status} ${method} ${path}`);
  return text.startsWith('{') ? JSON.parse(text) : text;
}

await call('GET', '/ready');
const hunt = await call('POST', '/api/admin/hunts', admin, { name: 'Smoke hunt' });
const poi = await call('POST', `/api/admin/hunts/${hunt.id}/pois`, admin, {
  name: 'Town Hall',
  latitude: 11.0168,
  longitude: 76.9558,
});
const treasure = await call('POST', `/api/admin/pois/${poi.id}/treasures`, admin, {
  name: 'Golden Compass',
  points: 100,
});
await call('POST', `/api/admin/hunts/${hunt.id}/publish`, admin);
const content = await call('GET', `/api/hunts/${hunt.id}/content?clientVersion=1`);
assert.equal(content.content.pois[0].treasures[0].points, 100);

const player = await call('POST', '/api/players', {}, { displayName: 'Smoke tester' });
const auth = { authorization: `Bearer ${player.token}` };
const checkIn = await call('POST', `/api/players/${player.playerId}/check-ins`, auth, {
  huntId: hunt.id,
  poiId: poi.id,
});
const claimHeaders = { ...auth, 'idempotency-key': randomUUID() };
const claimBody = { treasureId: treasure.id, checkInId: checkIn.checkInId };
const claim = await call('POST', '/api/claims', claimHeaders, claimBody);
assert.deepEqual(await call('POST', '/api/claims', claimHeaders, claimBody), claim);

const photo = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(2_500_000)]);
const start = () =>
  call('POST', '/api/uploads', auth, {
    claimId: claim.claimId,
    filename: 'proof.jpg',
    contentType: 'image/jpeg',
    totalBytes: photo.length,
    sha256: createHash('sha256').update(photo).digest('hex'),
  });
const upload = await start();
const send = (n: number) =>
  call(
    'PUT',
    `/api/uploads/${upload.uploadId}/parts/${n}`,
    auth,
    photo.subarray((n - 1) * upload.partSize, n * upload.partSize),
  );
await send(1);
const resumed = await start();
assert.equal(resumed.uploadId, upload.uploadId);
for (const n of resumed.missingParts) await send(n);
const done = await call('POST', `/api/uploads/${upload.uploadId}/complete`, auth);
assert.equal(done.status, 'completed');

const board = await call('GET', `/api/leaderboards/hunts/${hunt.id}`);
assert.equal(board.entries[0].points, 100);
assert.match(await call('GET', '/metrics'), /claims_total/);
console.log('Smoke test passed');
