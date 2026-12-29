# Decisions and evidence

## Decisions

**SQLite instead of PostgreSQL.** The assignment allows either. SQLite needs no second service, and its write lock makes claim transactions simple to reason about. The cost is one writer at a time on one machine.

**Claims are the only score record.** Leaderboards sum `claims` on read. There is no totals table, so nothing can disagree with the claims. The cost is slower reads as claims grow; a totals table updated in the claim transaction would be the next step.

**Two unique constraints guard scoring.** `(player_id, treasure_id)` prevents a second score, and `(player_id, idempotency_key)` makes retries safe. Claims run in `BEGIN IMMEDIATE` transactions, so a simultaneous duplicate waits and then sees the first claim. A player can claim each treasure once, ever.

**A different key for a claimed treasure returns 409.** The response includes the existing claim, so a client that lost its key can still recover.

**Points come from the live published version.** Unpublished admin edits never affect scoring. Clients cannot choose an older version with a higher value.

**Stored content and client formats are separate.** Snapshots are stored in one internal form, and a serializer per client version shapes the response. Database triggers block changes to published versions. Version 2 is a deliberate breaking change so that compatibility is tested against something real.

**Uploads are ordered so that a crash is always recoverable.** A part counts only after it is on disk and recorded. Completion verifies, flushes, renames atomically, updates the database, and only then deletes the parts. Dying at any point leaves an upload that can be resumed or completed again.

**The photo checksum is required.** The guide made it optional. Requiring it lets the server detect any corruption and recognise a restarted upload of the same photo.

**Players get a random token at registration.** Only its hash is stored. This is enough to stop impersonation, but it is not a full account system.

**Few dependencies.** Node's own SQLite driver, test runner and TypeScript support replace an ORM, a test framework and a dev runner.

## Evidence

Everything in this section was run and reported by the AI agent (Claude Code) on 2026-12-29, on macOS with Node.js 26.8.1.

| Command                                             | Result              |
| --------------------------------------------------- | ------------------- |
| `npm run lint`                                      | Passed              |
| `npm run typecheck`                                 | Passed              |
| `npm test`                                          | 36 passed, 0 failed |
| `npm run build`                                     | Passed              |
| `node scripts/smoke.ts` against the compiled server | Passed              |

The old-client compatibility test is `an old client can read content published after newer features were used`. Run it alone with:

```bash
node --test --test-name-pattern="old client" tests/content.test.ts
```

SQLite calls are synchronous, so requests inside one process cannot truly race. The concurrency tests therefore run three server processes on one database: 90 parallel duplicate claims produced one `201` and one score.

Docker was not installed on that machine. The container is built and exercised by the `container` job in CI; see the Actions tab for its result.

### Bugs the tests found

- **Startup race.** Processes opening a new database together could crash with `database is locked`, because switching to WAL mode ignores the busy timeout. Startup now retries. The multi-process tests then passed six times in a row.
- **Slow shutdown.** A request in flight at shutdown left its connection open for up to 72 seconds. Remaining connections are now closed after `SHUTDOWN_GRACE_MS`. The regression test fails without this fix.

### Checked by the project owner

_Nothing recorded yet. Add what you ran and what you saw, separately from the agent's results above._

## How the AI was directed

The owner supplied the assignment guide and asked for a complete project, built agentically and pushed to their GitHub account. The agent chose the stack, wrote the code, tests and documents, and ran the checks. The specification is in [AGENT_SPEC.md](AGENT_SPEC.md).

## Limitations

- **One machine.** SQLite and local photo storage do not span hosts. Scaling out needs PostgreSQL and shared object storage such as MinIO.
- **Location is not verified.** Check-in coordinates are stored as sent, and GPS can be faked.
- **One admin key.** There are no admin accounts, roles or audit log.
- **Player tokens do not expire** and cannot be recovered or revoked.
- **Rate limits are per process and per IP.** Behind a proxy, all clients share the proxy's address until Fastify's `trustProxy` is configured.
- **Photos get a signature check only.** They are not decoded, scanned or moderated.
- **Completed photos are kept indefinitely.** A retention policy is still needed.
- **No load testing** has been done.
