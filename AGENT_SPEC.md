# Agent specification

This is the specification Claude Code worked from. It was derived from the assignment guide supplied with the request.

## Instructions given

The user supplied the "AR Treasure Hunt Backend" guide and asked, in summary, to:

1. Create a new project from it, implemented with an agentic approach.
2. Set everything up as a complete project.
3. Push it to their GitHub account.

The guide marks its stack, schema and routes as suggestions. Choices among them were the agent's and are listed in [DECISIONS.md](DECISIONS.md).

## Required behaviour

| Area          | Requirement                                                                             | Proven by                                          |
| ------------- | --------------------------------------------------------------------------------------- | -------------------------------------------------- |
| Content       | Admins manage hunts, POIs and treasures; publishing creates an immutable version        | `tests/content.test.ts`                            |
| Compatibility | An old client can read newer content; unsupported clients get an explicit error         | `tests/content.test.ts`                            |
| Claims        | Retried or simultaneous claims score exactly once                                       | `tests/claims.test.ts`, `tests/processes.test.ts`  |
| Uploads       | Interrupted uploads resume; repeated parts are safe; corrupt data never becomes a photo | `tests/uploads.test.ts`, `tests/processes.test.ts` |
| Leaderboards  | Per-hunt and overall totals match committed claims                                      | `tests/claims.test.ts`, `tests/processes.test.ts`  |
| Operations    | Health, readiness, metrics, structured logs                                             | `tests/ops.test.ts`                                |
| Delivery      | One-command container start; CI builds and tests                                        | `.github/workflows/ci.yml`                         |

## Rules

- Database constraints are the last line of defence against double scoring; no in-memory locks.
- A player's identity comes from their token, never from the request body.
- A photo is never visible before it is complete, verified and durable.
- File paths are built only from server-generated values.
- Metric labels contain no IDs; logs contain no tokens.
- Verification claims are limited to commands that were run and observed.

## Working loop

1. Check which tools the machine has, and choose a stack that can be verified there.
2. Write the schema and constraints, then services, then routes.
3. Test behaviour over real HTTP, using separate processes where concurrency or crashes matter.
4. For each failure, find the cause and show that the test fails without the fix.
5. Run lint, type check, tests, build and the smoke script before committing.
