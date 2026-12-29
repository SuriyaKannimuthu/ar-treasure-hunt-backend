import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import {
  claimedPlayer,
  createPlayer,
  jpeg,
  PART,
  part,
  putPart,
  sha,
  startApp,
  startUpload,
} from './helpers.ts';

async function setup(t: TestContext, size = PART * 2 + 10) {
  const server = await startApp(t);
  const { player, claimId } = await claimedPlayer(server.api);
  const photo = jpeg(size);
  const started = await startUpload(server.api, player.token, claimId, photo);
  assert.equal(started.status, 201);
  const uploadId = started.json.uploadId as string;
  const { api } = server;
  const { token } = player;
  const url = `/api/uploads/${uploadId}`;
  const photos = join(server.env.UPLOAD_DIR, 'photos');
  return {
    ...server,
    token,
    claimId,
    photo,
    uploadId,
    url,
    photos,
    tmp: join(server.env.UPLOAD_DIR, 'tmp', uploadId),
    put: (n: number, body = part(photo, n)) => putPart(api, token, uploadId, n, body),
    status: async () => (await api('GET', url, { token })).json,
    complete: () => api('POST', `${url}/complete`, { token }),
  };
}

test('parts can arrive out of order and the stored photo is byte-identical', async (t) => {
  const s = await setup(t);
  for (const n of [3, 1, 2]) assert.equal((await s.put(n)).status, 200);
  assert.equal((await s.api('GET', `${s.url}/photo`, { token: s.token })).status, 404);

  assert.equal((await s.complete()).json.status, 'completed');
  assert.equal(sha(readFileSync(join(s.photos, `${s.uploadId}.jpg`))), sha(s.photo));
  assert.equal(existsSync(s.tmp), false, 'parts are cleaned up');

  const download = await fetch(`${s.app.listeningOrigin}${s.url}/photo`, {
    headers: { authorization: `Bearer ${s.token}` },
  });
  assert.equal(download.headers.get('content-type'), 'image/jpeg');
  assert.equal(sha(Buffer.from(await download.arrayBuffer())), sha(s.photo));
  assert.equal((await s.api('GET', `${s.url}/photo`, { admin: true })).status, 200);
});

test('a connection dropped mid-part leaves that part missing, then resumes', async (t) => {
  const s = await setup(t);
  await s.put(1);
  await new Promise<void>((resolve) => {
    const req = request(`${s.app.listeningOrigin}${s.url}/parts/2`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${s.token}`,
        'content-type': 'application/octet-stream',
        'content-length': PART,
      },
    });
    req.on('error', () => resolve());
    req.write(part(s.photo, 2).subarray(0, 500), () => setTimeout(() => req.destroy(), 100));
  });
  assert.deepEqual((await s.status()).missingParts, [2, 3]);
  const early = await s.complete();
  assert.equal(early.status, 409);
  assert.deepEqual(early.json.error.details.missingParts, [2, 3]);
  assert.deepEqual(readdirSync(s.photos), []);

  await s.put(2);
  await s.put(3);
  assert.equal((await s.complete()).json.status, 'completed');
  assert.equal(sha(readFileSync(join(s.photos, `${s.uploadId}.jpg`))), sha(s.photo));
});

test('re-sent parts are safe and conflicting ones are refused', async (t) => {
  const s = await setup(t);
  assert.equal((await s.put(1)).json.duplicate, false);
  assert.equal((await s.put(1)).json.duplicate, true);
  const conflict = await s.put(1, jpeg(PART));
  assert.equal(conflict.json.error.code, 'PART_CONFLICT');

  const racing = await Promise.all(Array.from({ length: 8 }, () => s.put(2)));
  assert.equal(racing.filter((r) => r.json.duplicate === false).length, 1);
  await s.put(3);
  assert.equal((await s.complete()).json.status, 'completed');
  assert.equal(readFileSync(join(s.photos, `${s.uploadId}.jpg`)).length, s.photo.length);
});

test('completion is idempotent, including in parallel', async (t) => {
  const s = await setup(t);
  for (const n of [1, 2, 3]) await s.put(n);
  const results = await Promise.all(Array.from({ length: 8 }, s.complete));
  assert.deepEqual(
    results.map((r) => [r.status, r.json.status]),
    Array(8).fill([200, 'completed']),
  );
  assert.equal((await s.complete()).status, 200);
  assert.deepEqual(readdirSync(s.photos), [`${s.uploadId}.jpg`]);
  assert.equal((await s.put(1)).status, 409);
});

test('corrupt bytes never become a photo and the upload can recover', async (t) => {
  const s = await setup(t);
  const bad = Buffer.from(part(s.photo, 2));
  bad[0] = (bad[0] as number) ^ 1;
  const checked = await s.api('PUT', `${s.url}/parts/2`, {
    token: s.token,
    headers: { 'x-part-sha256': sha(part(s.photo, 2)) },
    body: bad,
  });
  assert.equal(checked.json.error.code, 'PART_CHECKSUM_MISMATCH');

  await s.put(1);
  await s.put(2, bad);
  await s.put(3);
  const res = await s.complete();
  assert.equal(res.json.error.code, 'CHECKSUM_MISMATCH');
  assert.deepEqual(readdirSync(s.photos), []);
  assert.deepEqual((await s.status()).missingParts, [1, 2, 3]);

  for (const n of [1, 2, 3]) await s.put(n);
  assert.equal((await s.complete()).json.status, 'completed');
});

test('a crash between storing the photo and recording it is recoverable', async (t) => {
  const s = await setup(t);
  for (const n of [1, 2, 3]) await s.put(n);
  // The state left by dying after the rename but before the database update.
  writeFileSync(join(s.photos, `${s.uploadId}.jpg`), s.photo);
  assert.equal((await s.api('GET', `${s.url}/photo`, { token: s.token })).status, 404);
  await s.uploads.sweep(s.app.log);
  assert.equal((await s.complete()).json.status, 'completed');
});

test('starting the same photo again resumes it', async (t) => {
  const s = await setup(t);
  await s.put(1);
  const again = await startUpload(s.api, s.token, s.claimId, s.photo);
  assert.equal(again.status, 200);
  assert.equal(again.json.uploadId, s.uploadId);
  assert.deepEqual(again.json.missingParts, [2, 3]);
  const clash = await startUpload(s.api, s.token, s.claimId, s.photo, { totalBytes: 5 });
  assert.equal(clash.status, 409);
});

test('limits, types and sizes are enforced', async (t) => {
  const s = await setup(t);
  const start = (o: object) => startUpload(s.api, s.token, s.claimId, jpeg(50), o);
  assert.equal((await start({ totalBytes: 100_001 })).status, 413);
  assert.equal((await start({ contentType: 'text/html' })).status, 400);
  assert.equal((await start({ sha256: 'zz' })).status, 400);
  assert.equal((await start({ claimId: 'nope' })).status, 404);
  assert.equal((await s.put(1, jpeg(PART - 1))).json.error.code, 'PART_SIZE_MISMATCH');
  assert.equal((await s.put(1, jpeg(PART + 1))).json.error.code, 'PART_SIZE_MISMATCH');
  assert.equal((await s.put(4, jpeg(10))).status, 400);
  assert.equal((await s.put(0, jpeg(10))).status, 400);
  const json = await s.api('PUT', `${s.url}/parts/1`, { token: s.token, body: { a: 1 } });
  assert.equal(json.status, 415);
  assert.deepEqual((await s.status()).receivedParts, []);
});

test('a file that is not an image is rejected; hostile filenames are inert', async (t) => {
  const s = await setup(t);
  const text = Buffer.from('<script>alert(1)</script>');
  const started = await startUpload(s.api, s.token, s.claimId, text, {
    filename: '../../../evil.sh',
  });
  const { uploadId } = started.json;
  await putPart(s.api, s.token, uploadId, 1, text);
  const res = await s.api('POST', `/api/uploads/${uploadId}/complete`, { token: s.token });
  assert.equal(res.json.error.code, 'NOT_AN_IMAGE');
  assert.deepEqual(readdirSync(s.photos), []);
  assert.deepEqual(readdirSync(s.env.UPLOAD_DIR).sort(), ['photos', 'tmp']);
});

test('uploads are invisible to other players', async (t) => {
  const s = await setup(t);
  const { token } = await createPlayer(s.api);
  const attempts = await Promise.all([
    s.api('GET', s.url, { token }),
    putPart(s.api, token, s.uploadId, 1, part(s.photo, 1)),
    s.api('POST', `${s.url}/complete`, { token }),
    s.api('DELETE', s.url, { token }),
    s.api('GET', `${s.url}/photo`, { token }),
    startUpload(s.api, token, s.claimId, s.photo),
  ]);
  assert.deepEqual(
    attempts.map((r) => r.status),
    Array(6).fill(404),
  );
  assert.equal((await s.api('GET', s.url)).status, 401);
});

test('cancelling removes parts and allows a fresh start', async (t) => {
  const s = await setup(t);
  await s.put(1);
  const cancel = () => s.api('DELETE', s.url, { token: s.token });
  assert.equal((await cancel()).status, 204);
  assert.equal((await cancel()).status, 204);
  assert.equal(existsSync(s.tmp), false);
  assert.equal((await s.put(2)).status, 409);
  assert.equal((await startUpload(s.api, s.token, s.claimId, s.photo)).status, 201);
});

test('cleanup expires only abandoned uploads and removes orphaned photos', async (t) => {
  const s = await setup(t);
  await s.put(1);
  writeFileSync(join(s.photos, 'upload_orphan.jpg'), 'x');
  assert.deepEqual(await s.uploads.sweep(s.app.log), { expired: 0, removed: 1, lost: 0 });
  assert.equal((await s.status()).status, 'pending');

  s.db.run("UPDATE photo_uploads SET updated_at = '2020-01-01T00:00:00.000Z'");
  assert.deepEqual(await s.uploads.sweep(s.app.log), { expired: 1, removed: 1, lost: 0 });
  assert.equal((await s.status()).status, 'expired');
  assert.equal(existsSync(s.tmp), false);
});
