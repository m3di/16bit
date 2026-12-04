# Sprint 8 backlog: hardening

The initial plan for M7. Once the maintainer has answered the questions, each entry becomes a task in the Build hub (`create_item` in `build-tasks`, D90). The M7 tasks already in the hub (BLD-10, BLD-11, BLD-25; their GitHub issues #214, #215 and #338 were closed when they moved into the hub) are reused, not duplicated. From then on the Build hub is the source of truth, and this file is not edited.

**Direction (maintainer, 2026-12-05):** finish 16bit's development before any deployment. The milestones are:
- **M7:** hardening, this plan.
- **M8:** a focused UI pass, which the maintainer starts later (`team/draft-M8-ui-pass.md`).
- **M9:** running as a team's shared memory (`team/draft-M9-shared-memory.md`).
- **M10:** the first deployment, planned in that deployment's own private repository.

OIDC is dropped (D73 amended): the first deployment signs people in through a login gateway (D72).

**Sprint goal:** 16bit can be trusted with real data. Every major function has an end-to-end test, sharded across runners. The backend runs as several instances behind a load balancer and holds up under D75's load. It has probes, logs and metrics. Hubs can be exported whole and webhooks are signed, and operators have backup and restore docs.

**What exists today** (checked against `main` at dfaf321):
- **E2E:**
  - 39 spec files run as one CI job of 6 to 7.5 minutes against a 15-minute limit, with no sharding. Specs are written shard-safe (ARCHITECTURE "CI").
  - No spec covers `POST /items/batch`, upsert by key, `GET /changes`, neighbours, attribute usage, search over HTTP or in the UI, or trusted-header sign-in (D72).
  - The MCP tools `batch_write`, `upsert_item`, `neighbours`, `get_changes`, `read_view`, `renew_claim`, `create_item` and `react` aren't exercised end to end.
  - D35 asks for every major function.
- **Load:** the budget tests (vitest and Playwright) time single requests on one process. There is no load harness. D75's target is up to 2,000 items per hub and 5 to 15 agents writing tens of times a minute.
- **Several instances:**
  - **Already fine:** sessions are in Postgres, MCP is stateless (D87), schema locks are advisory locks, `seq` comes from the database, and the feed fans out because each instance LISTENs (ARCHITECTURE).
  - **Not fine:**
    - the sign-in and invite rate limiter is in memory, per process (`auth/rate-limit.ts` names M7);
    - Fastify has no `trustProxy`, so behind a proxy every client shares one IP and one sign-in budget (#338);
    - D83's in-flight limit (4 per principal) and the feed's 10 sockets per session are counted per instance, and their comments accept that.
- **Operations:** `/health` (`SELECT 1`) is the only probe. Fastify runs with `logger: false`, so nothing is logged per request. There's no metrics endpoint, and the pool is fixed at `max: 10`. SIGTERM closes sockets with 1001. Config comes only from env.
- **Webhooks:** D23 ("signed webhooks") and D73. No code, schema or contract.
- **Export:** D71 templates (structure, no items). Full export is #214 (BLD-10).
- **Backup:** only the team stack's `team:backup` and `team:restore`, tested in CI. Operator docs are #215 (BLD-11).
- **Carried from M6:** BLD-60 (CET/EET/MET/WET group differently in summer) and the core-docs batch waiting for the maintainer's yes. BLD-14 (#219) is unscheduled.
- The last migration is `0021_active_principals`, so M7's is 0022.

## Questions for the maintainer

**Answered (maintainer, 2026-12-05): every recommendation is accepted.** In particular, Q4's secret is encrypted with `WEBHOOK_SECRET_KEY`, Q7's pass rules stand, and the core-docs batch rides in M7-01 (which still waits for the maintainer's yes before it merges, as every gated PR does).

**Q1. Running as several instances.**
- Sign-in and invite rate limits move to Postgres: one small table of buckets, swept by the same query that checks them (migration 0022). The alternative, per-instance limits, multiplies the budget by the instance count.
- `trustProxy` comes from `TRUSTED_PROXIES` (D72's allowlist), so `request.ip` is the client's. #338 also keys the limits by login.
- D83's in-flight limit and the 10 sockets per session stay per instance, as their comments already accept, and ARCHITECTURE says so.
- `DATABASE_POOL_MAX` becomes an env var (default 10). Aggregate `work_mem` keeps sizing against it.
- **Recommendation:** all four. The Postgres limiter is gated (migration).

**Q2. Probes, logs and metrics.**
- `/health/live` (the process is up, no database) and `/health/ready` (the database is reachable and the instance isn't shutting down). `/health` stays as an alias of ready.
- Fastify's JSON logger is on, one line per request: method, route pattern, status, duration and principal ID. Never bodies, cookies, keys or emails.
- `/metrics` in Prometheus format: requests by route and status, MCP tool calls by tool, feed sockets, pool use and webhook deliveries.
- **Recommendation:** yes.

**Q3. Rollouts.** During a rolling update, instances of two releases serve at once. Migrations stay compatible with the previous release for one deploy: expand, then contract. This becomes a rule in ARCHITECTURE, and the reviewer checks it on every migration. **Recommendation:** yes; this is a new decision.

**Q4. Webhooks (D23).** Gated: migration, contracts, ROLES.
- **Who:** hub admins create, list, pause, resume, rotate and delete a hub's webhooks, in hub settings and through the HTTP API. Agents can't manage them.
- **What:**
  - The events `/changes` already carries (item created, changed, deleted; comment created, edited, deleted), filtered by folder and event kind.
  - The body is the same `change` shape with its `seq`. `seq` is the workspace's counter, shared by every hub's revisions and comments, so a hub's webhook sees gaps. Receivers order by it and must not expect it to be dense.
- **Signing:**
  - HMAC-SHA256 over `timestamp.body`, with a per-webhook secret shown once on create, in a `16bit-Signature: t=…,v1=…` header. Receivers reject anything older than 5 minutes.
  - HMAC needs the secret readable, so it can't be hashed like agent keys. Either it is **encrypted with an operator key** (`WEBHOOK_SECRET_KEY`, AES-256-GCM; losing the key means re-creating webhooks) or **stored in plain text** in a column only the delivery path reads, and no API read returns it.
  - **Rotate** issues a new secret, shown once. The old one keeps signing as a second `v1=` for 24 hours.
  - **Recommendation:** encrypted.
- **Delivery:**
  - At least once, in `seq` order per webhook, from a Postgres outbox worked by whichever instance takes it, so nothing needs a leader.
  - An instance claims a webhook with a short lease (`delivering_until`, set in a quick transaction), so it holds no connection during the HTTP request. It then sends only that webhook's oldest pending delivery, so two instances never send one webhook's rows out of order.
  - A failing delivery holds its webhook back. It retries with backoff for 24 hours, then the webhook pauses itself, and resuming starts from the held row.
  - Deliveries are kept 7 days for a log in the UI, and the delivery query deletes older ones as it goes, so there's no separate expiry job (D74).
  - The delivery loop in each instance is the API's first background work. It exists because D23 promises webhooks, and ARCHITECTURE says so.
- **Safety:**
  - HTTPS only. Private, loopback and link-local addresses are refused, checked after DNS resolution, and the request connects to the address that was checked, so DNS rebinding can't slip in. The operator can allow private addresses with `WEBHOOK_ALLOW_PRIVATE=1`.
  - A 10-second timeout and no redirects.
- **Recommendation:** as above.

**Q5. Full hub export (#214).**
- One streamed NDJSON file. Its first line is `{ format: "16bit.hub-export", version: 1 }`, followed by:
  - the D71 template;
  - items with values and external keys;
  - links (a relation into a hub the exporter can't see is listed by ID only);
  - revisions with causes;
  - comments with reactions.
- Hub admins only, under their row-level security.
- No import in M7: restore is the database backup (Q6).
- **Recommendation:** yes, export only.

**Q6. Backup and restore docs (#215).**
- `docs/OPERATIONS.md` covers `pg_dump -Fc` on a schedule, restoring into a fresh database and then migrating, and a restore drill. It also covers the env vars, probes, logs and metrics from Q1 and Q2.
- It's general, with no particular platform. The team stack's commands stay as they are.
- **Recommendation:** yes.

**Q7. Load test.**
- k6 (pinned), in CI only, never locally. CI's compose runs 3 API instances behind a small proxy, with one Postgres.
- The load: a 2,000-task project hub (`seed:large --project`), 15 agents patching and claiming over MCP and HTTP, and 50 people reading views and holding feed sockets.
- **Pass:**
  - p95 within the existing budgets, and no errors;
  - every feed client sees every change, whichever instance it's connected to;
  - an instance killed mid-run loses no acknowledged write, and its clients reconnect and catch up.
- Throughput at 1 and 3 instances is recorded in the job summary, but it isn't a gate: one CI machine shares its CPUs with Postgres, so the ratio says little.
- **Recommendation:** yes.

**Q8. E2E sharding.** Three shards in a matrix, with a merged HTML report, and the `budgets` project in its own job. New specs cover every gap above, plus webhooks (with a receiver inside the test) and export. **Recommendation:** yes.

**Q9. OIDC is dropped.** The hub tasks BLD-12 (#216), BLD-24 (#337) and BLD-26 (#339) are marked done as not planned, with a cause, and D73 is amended in this PR. A gateway (D72) covers single sign-on. **Recommendation:** yes, as you decided.

**Q10. Held items.** The core-docs batch rides in M7-01 if you say yes to it. BLD-60 joins wave 1. BLD-14 stays unscheduled.

## Tasks

### Gate batch (maintainer review)

**M7-01 Contracts and migration 0022** (backend, needs-human). One PR, reviewed, then your yes. It contains:
- the rate-limit bucket table;
- the webhook and delivery tables with row-level security;
- the webhook and export shapes in `packages/core`;
- ROLES rows for webhooks and export;
- the ARCHITECTURE and DECISIONS entries for Q1, Q3, Q4 and Q9;
- the core-docs batch, if you say yes.

### Backend

- **M7-02 Several instances** (Q1, #338). Depends on M7-01.
- **M7-03 Probes, logs and metrics** (Q2). It can start before M7-01.
- **M7-04 Webhooks API and delivery** (Q4). Depends on M7-01.
- **M7-05 Full hub export** (#214, Q5). Depends on M7-01.
- **BLD-60**, the time-zone grouping.

### Frontend

**M7-06 Webhooks in hub settings, and export** (list, create with the secret shown once, pause, resume, rotate, delete, the delivery log, the export button). It uses existing kit parts; the M8 UI pass restyles it. Depends on M7-04 and M7-05.

### Infra

- **M7-07 E2E sharding** (Q8): the matrix, the merged report, and the budgets job.
- **M7-08 `docs/OPERATIONS.md`** (#215, Q6). After M7-02 and M7-03.

### QA

- **M7-09 The coverage gaps** (Q8), split across the shards, plus specs for webhooks and export once they land.
- **M7-10 The load test** (Q7). Depends on M7-02 and M7-03.

### Lead

**M7-11 The M7 report.**

## Sequence (3 agents at a time)

- **Wave 0:** answered. M7-01 is built, then merged after your yes.
- **Wave 1** (none of these needs M7-01): M7-03 (backend), M7-07 (infra) and M7-09's first gaps (QA), then BLD-60.
- **Wave 2:** M7-02, then M7-04 and M7-05 (backend). M7-09 continues.
- **Wave 3:** M7-06 (frontend), M7-08 (infra), and M7-10 (QA) once M7-02 and M7-03 are in.
- **Wave 4:** the M7 report, then stop for you. M8 starts when you start it.

## Exit

Every major function has an end-to-end test, and the suite runs in three shards. The load test passes with 3 instances behind a proxy, including losing one mid-run. Hubs export whole, and webhooks deliver signed, in order, and safely. `docs/OPERATIONS.md` covers running, backing up and restoring.

## Deferred

- Hub import from an export, and export across a whole workspace.
- Tracing, dashboards and alerts.
- An event or automation engine (D23).
- A shared in-flight limit and socket cap across instances.
- Read replicas, caching and sharding ("Later" in ROADMAP).
- Kubernetes manifests: M10 writes them for its cluster.
