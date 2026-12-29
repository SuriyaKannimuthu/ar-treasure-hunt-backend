# AR Treasure Hunt Backend

[![CI](https://github.com/suriyakannimuthu/ar-treasure-hunt-backend/actions/workflows/ci.yml/badge.svg)](https://github.com/suriyakannimuthu/ar-treasure-hunt-backend/actions/workflows/ci.yml)

Backend for an augmented-reality treasure hunt. Players visit points of interest (POIs), check in, claim treasures for points, and upload photos as proof. The AR client itself is out of scope.

- **No double scoring.** Retried and simultaneous claims award points exactly once, enforced by the database.
- **Photos survive bad networks.** Uploads are sent in parts and resume after a dropped connection or a server crash.
- **Old clients keep working.** Published content is immutable and served in each client's schema version.
- **Leaderboards cannot drift.** Totals are summed from the claims themselves.

Built with Node.js, TypeScript, Fastify and SQLite. See [DECISIONS.md](DECISIONS.md) for the reasoning and test evidence, and [AGENT_SPEC.md](AGENT_SPEC.md) for the specification the coding agent worked from.

## Run it

With Docker:

```bash
docker compose up --build
```

Without Docker (Node.js 24 or newer; `.nvmrc` pins 26):

```bash
npm ci
cp .env.example .env    # then set ADMIN_API_KEY
npm run dev
```

The API listens on http://127.0.0.1:3000. Migrations run at startup. To run the full player journey against it:

```bash
ADMIN_API_KEY=<your key> node scripts/smoke.ts
```

Under Docker Compose the admin key defaults to `local-dev-admin-key`, which the script also uses by default. Set `ADMIN_API_KEY` to your own value anywhere other than your own machine.

| Command                             | Purpose                                      |
| ----------------------------------- | -------------------------------------------- |
| `npm run dev`                       | Start with reload                            |
| `npm run build`, `npm start`        | Compile and run the compiled server          |
| `npm test`                          | All tests                                    |
| `npm run lint`, `npm run typecheck` | Static checks                                |
| `npm run format`                    | Format the code                              |
| `npm run db:migrate`                | Apply migrations without starting the server |
| `docker compose down`               | Stop (add `-v` to also delete all data)      |

## API

Admin routes need `X-Admin-Key`. Player routes need `Authorization: Bearer <token>`, using the token returned once by `POST /api/players`.

| Method and path                                | Auth            | Purpose                                                  |
| ---------------------------------------------- | --------------- | -------------------------------------------------------- |
| `POST /api/admin/hunts`                        | Admin           | Create a hunt                                            |
| `GET /api/admin/hunts/:id`                     | Admin           | Read the editable draft                                  |
| `PATCH /api/admin/hunts/:id`                   | Admin           | Edit, archive or reactivate                              |
| `POST /api/admin/hunts/:id/pois`               | Admin           | Add a POI                                                |
| `PATCH /api/admin/pois/:id`                    | Admin           | Edit or deactivate a POI                                 |
| `POST /api/admin/pois/:id/treasures`           | Admin           | Add a treasure                                           |
| `PATCH /api/admin/treasures/:id`               | Admin           | Edit or deactivate a treasure                            |
| `POST /api/admin/hunts/:id/publish`            | Admin           | Publish the draft as the next version                    |
| `GET /api/hunts`                               | None            | List active hunts                                        |
| `GET /api/hunts/:huntId/content`               | None            | Published content; `?clientVersion=`, `?contentVersion=` |
| `POST /api/players`                            | None            | Register and receive a token                             |
| `POST /api/players/:playerId/check-ins`        | Player          | Check in at a POI                                        |
| `POST /api/claims`                             | Player          | Claim a treasure; needs `Idempotency-Key`                |
| `GET /api/leaderboards/hunts/:huntId`          | None            | One hunt's leaderboard                                   |
| `GET /api/leaderboards/overall`                | None            | Leaderboard across hunts                                 |
| `POST /api/uploads`                            | Player          | Start or resume a photo upload                           |
| `GET /api/uploads/:uploadId`                   | Player          | Status and missing parts                                 |
| `PUT /api/uploads/:uploadId/parts/:partNumber` | Player          | Send one part                                            |
| `POST /api/uploads/:uploadId/complete`         | Player          | Verify and store the photo                               |
| `DELETE /api/uploads/:uploadId`                | Player          | Cancel                                                   |
| `GET /api/uploads/:uploadId/photo`             | Player or admin | Download a completed photo                               |
| `GET /health`, `/ready`, `/metrics`            | None            | Liveness, readiness, Prometheus metrics                  |

Lists accept `?limit=` (1–100, default 20) and `?offset=`. Errors share one shape:

```json
{ "error": { "code": "ALREADY_CLAIMED", "message": "…", "details": {}, "requestId": "…" } }
```

### Claiming a treasure

```bash
curl -X POST http://127.0.0.1:3000/api/claims \
  -H "Authorization: Bearer $TOKEN" \
  -H "Idempotency-Key: $(uuidgen)" \
  -H "Content-Type: application/json" \
  -d '{"treasureId":"treasure_…","checkInId":"checkin_…"}'
```

Generate one key per claim and reuse it for every retry.

| Situation                               | Response                                                       |
| --------------------------------------- | -------------------------------------------------------------- |
| First claim                             | `201` with the claim                                           |
| Same key again                          | `200` with the original claim and `Idempotency-Replayed: true` |
| Different key, treasure already claimed | `409 ALREADY_CLAIMED`, with the existing claim in `details`    |
| Same key, different claim               | `422 IDEMPOTENCY_KEY_REUSED`                                   |
| No check-in at the treasure's POI       | `422 CHECK_IN_REQUIRED`                                        |

### Uploading a photo

1. `POST /api/uploads` with `claimId`, `filename`, `contentType` (JPEG, PNG or WebP), `totalBytes` and `sha256`. The response gives `uploadId`, `partSize` and `totalParts`.
2. `PUT` each part as `application/octet-stream`. Every part is `partSize` bytes except the last. An optional `X-Part-SHA256` header catches corruption early.
3. After an interruption, read `missingParts` from the status route and send only those. If the `uploadId` was lost, repeat step 1 with the same photo to get it back.
4. `POST …/complete`. The photo becomes visible only after its size, checksum and file signature are verified.

Repeating any step is safe.

### Content versions

`contentVersion` counts publishes of a hunt. `clientVersion` selects the response shape:

| `clientVersion` | Shape                                                                       |
| --------------- | --------------------------------------------------------------------------- |
| 1 (default)     | POIs with `latitude` and `longitude`; treasures with `id`, `name`, `points` |
| 2               | POIs with a nested `location`; adds hunt details, clues and metadata        |

Anything else gets `400 UNSUPPORTED_CLIENT_VERSION` with the supported list. Responses carry an `ETag`, so clients can poll cheaply.

## Configuration

Every variable is listed in [.env.example](.env.example). Only `ADMIN_API_KEY` (at least 16 characters) is required.

## Layout

```text
migrations/          SQL schema
src/app.ts           Wires the app together
src/server.ts        Process startup and shutdown
src/db/              SQLite connection, transactions, migrations
src/modules/         One folder per feature: hunts, content, players, claims, uploads, leaderboard, ops
src/shared/          Auth, errors, validation, metrics
tests/               Behavioural tests over real HTTP, some with several server processes
scripts/smoke.ts     End-to-end check of a running server
```

## Operating it

- Back up the database and photos together: stop the service and copy the whole data directory.
- Unfinished uploads expire after `UPLOAD_TTL_HOURS` without a new part. Cleanup runs at startup and hourly.
- Photos are kept on local disk, so watch free space.
- `/metrics` has no authentication. Keep it on a private network or set `METRICS_ENABLED=false`.
- Several processes can share one database on the same machine, but not across machines. [DECISIONS.md](DECISIONS.md#limitations) covers what to change for that.
