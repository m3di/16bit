# Sprint 8 backlog: hardening and deployment

The initial plan for M7. Once the maintainer has answered the questions, each entry becomes a task in the Build hub (`create_item` in `build-tasks`, D90). The six M7 issues already in the hub (#214, #215, #216, #337, #338, #339, sprint-7) are reused, not duplicated. From then on the Build hub is the source of truth, and this file is not edited.

**Sprint goal:** 16bit runs on Kubernetes. A merge to `main` builds one image, runs the migration job and rolls the backend out with no manual step, and the backend scales horizontally under load (the M7 exit in `docs/ROADMAP.md`). Around that: e2e coverage for every major function, sharded; signed webhooks; a full hub export; backup and restore documentation; OIDC sign-in (D73).

**What exists today** (checked against `main` at dfaf321):
- **Image:** one multi-stage `Dockerfile` (D34), Node 26.13.1-alpine pinned by digest, `USER node`, `HEALTHCHECK` on `/health`. Targets `runtime` (default) and `team`. CI's `image` job builds it with `push: false` and smoke-tests compose and the team stack.
- **Migration:** `src/migrate.ts` runs as `MIGRATION_DATABASE_URL`, then creates the API login from `DATABASE_URL`. Kysely's `Migrator` takes a lock, so two runs at once are safe. Compose runs it as a one-shot `migrate` service before `app`. The last migration is `0021_active_principals`, so M7's is 0022.
- **No cluster anything:** no manifests, Helm or kustomize, no registry, no image push, no GitHub environments or secrets. ARCHITECTURE "Deployment target (M7)" says: one image from `main` pushed to an in-cluster registry, a migration job before rollout, stateless pods, self-hosted runners for deploys from `main` only. D36: forks never run on self-hosted runners.
- **Probes and logs:** `/health` runs `SELECT 1`; it is the only probe. Fastify runs with `logger: false`, so there is no request log. The pool is hard-coded at `max: 10`.
- **What already works across pods:** sessions are in Postgres; MCP is stateless (D87); schema locks are advisory locks; `seq` comes from the database; the feed fans out because each pod LISTENs (ARCHITECTURE). SIGTERM closes sockets with 1001.
- **What doesn't:**
  - the sign-in and invite rate limiter is in memory, per process (`auth/rate-limit.ts` says so and names M7);
  - Fastify has no `trustProxy`, so behind an ingress every client shares the proxy's IP and one sign-in budget (#338, BLD-25);
  - D83's in-flight limit (4 per principal) and the feed's 10 sockets per session are per pod. Their comments accept that.
- **E2E:** 39 spec files, one CI job of 6 to 7.5 minutes against a 15-minute limit, no sharding (specs are written shard-safe, ARCHITECTURE "CI"). No spec covers `POST /items/batch`, upsert by key, `GET /changes`, neighbours, attribute usage, search over HTTP or in the UI, or trusted-header sign-in (D72). D35 asks for every major function.
- **Load:** the budget tests (vitest and Playwright) time single requests on one process. There is no load harness. D75's target is up to 2,000 items per hub and 5 to 15 agents writing tens of times a minute.
- **Webhooks:** D23 ("signed webhooks") and D73; no code, schema or contract.
- **Export:** D71 templates (structure, no items). Full export is #214 (BLD-10).
- **Backup:** only the team stack's `team:backup` and `team:restore`, tested in CI. Operator docs are #215 (BLD-11).
- **Auth:** passwords (D42), invites (D43), agent keys, trusted header (D72, merged with migration 0018's external login). OIDC is #216 (BLD-12), gated; no OIDC library is installed. #337 (attach an external login, BLD-24) and #339 (`/v1/me` says how you signed in, BLD-26) are gated too.
- **Carried from M6:** BLD-60 (CET/EET/MET/WET group differently in summer) and the core-docs batch waiting on the maintainer's yes. BLD-14 (#219) is unscheduled, not M7, though the M6 report lists it there.

## Questions for the maintainer

Each has a recommendation. Q1 decides most of the rest.

**Q1. Which cluster does `main` deploy to?** The exit needs one.
- **(a) A cluster you provide** (k3s on a home server, a VPS, a managed one), as ARCHITECTURE describes: an in-cluster registry and a self-hosted runner in it. Needs a kubeconfig or the runner's registration from you, a GitHub environment `production` limited to `main`, and gated CI secrets.
- **(b) An ephemeral `kind` cluster inside CI** on GitHub-hosted runners: every merge to `main` builds the image, loads it into kind, applies the manifests, runs the migration job, rolls out, runs a smoke test and the load test. No secrets, nothing on your laptop. It proves the pipeline but leaves nothing running.
- **(c) Both:** build (b) first as the pipeline's test, then point the same manifests at (a) as the last, gated step.
- **Recommendation: (c),** with (b) as the exit proof if no real cluster is ready by then. Never a local cluster on your laptop.

**Q2. Registry.** For (a): the in-cluster registry as ARCHITECTURE says, or GitHub's `ghcr.io` (private) instead, which needs no extra service and only the workflow's own `GITHUB_TOKEN`. **Recommendation: `ghcr.io`,** and amend ARCHITECTURE. For (b) no registry is needed (`kind load`).

**Q3. Manifests: kustomize, no Helm.** A `deploy/` folder with a base (Deployment `app`, Service, Ingress, migration Job, HorizontalPodAutoscaler on CPU, PodDisruptionBudget, ServiceAccount, NetworkPolicy to Postgres) and overlays `kind` and `production`. Secrets are referenced by name, never committed. Postgres itself is outside the manifests (managed, or one StatefulSet in the `kind` overlay only). **Recommendation: yes.**

**Q4. Rollout order.** The deploy job applies the migration Job with the new image, waits for it, then updates the Deployment (rolling, `maxUnavailable: 0`). A failed migration stops the deploy with the old pods serving. Migrations stay backward compatible with the previous release for one deploy (expand, then contract), as a rule written into ARCHITECTURE. **Recommendation: yes;** this is a new decision.

**Q5. Running as several pods.**
- Sign-in and invite rate limits move to Postgres: one small table of buckets, swept by the same query (migration 0022). The alternative, per-pod limits, multiplies the budget by the pod count.
- `trustProxy` comes from `TRUSTED_PROXIES` (D72's allowlist), so `request.ip` is the client's (#338 also keys by login).
- D83's in-flight limit and the 10 sockets per session stay per pod, as their comments already accept; ARCHITECTURE says so.
- `DATABASE_POOL_MAX` becomes an env var (default 10), and aggregate `work_mem` keeps sizing against it.
- **Recommendation: all four.** The Postgres limiter is gated (migration).

**Q6. Probes and logs.** `/health/live` (process up, no database) and `/health/ready` (database reachable, not shutting down); `/health` stays as an alias of ready. Fastify's own JSON logger on, one line per request with method, route pattern, status, duration and principal ID, never bodies, cookies, keys or emails. No metrics endpoint in M7. **Recommendation: yes.**

**Q7. Webhooks (D23).** Gated: migration, contracts, ROLES.
- **Who:** hub admins create, list, pause and delete a hub's webhooks (UI under hub settings, and the HTTP API). Agents can't manage them.
- **What:** the events `/changes` already carries (item created, changed, deleted; comment created, edited, deleted), filtered by folder and event kind. The body is the same `change` shape with its `seq`. `seq` is the workspace's counter, shared by every hub's revisions and comments, so a hub's webhook sees gaps; receivers order by it and must not expect it to be dense.
- **Signing:** HMAC-SHA256 over `timestamp.body` with a per-webhook secret shown once on create, in a `16bit-Signature: t=…,v1=…` header; receivers reject anything older than 5 minutes. HMAC needs the secret readable, so it can't be hashed like agent keys. Either it is **encrypted with an operator key** (`WEBHOOK_SECRET_KEY`, AES-256-GCM; losing the key means re-creating webhooks), or it is **stored in plain text** in a column only the delivery path reads (no API read returns it). **Recommendation: encrypted.** A **rotate** action issues a new secret shown once; the old one keeps signing (a second `v1=`) for 24 hours.
- **Delivery:** at least once, in `seq` order per webhook, from a Postgres outbox worked by whichever pod takes it, so nothing needs a leader. A pod locks the *webhook* (`FOR UPDATE SKIP LOCKED` on the webhook row), then takes only that webhook's oldest pending delivery, so two pods never send one webhook's rows out of order. A failing delivery holds its webhook back: retries with backoff for 24 hours, then the webhook pauses itself, and resuming starts from the held row. Deliveries are kept 7 days for a log in the UI, and the delivery query deletes older ones as it goes, as Q5's limiter does, so there is no separate expiry job (D74). The delivery loop in each pod is the API's first background work; it exists because D23 promises webhooks, and ARCHITECTURE says so.
- **Safety:** HTTPS only, and private, loopback and link-local addresses are refused, checked after DNS resolution, and the request connects to the address that was checked (no second lookup, so DNS rebinding can't slip in), unless the operator sets `WEBHOOK_ALLOW_PRIVATE=1`. A 10-second timeout and no redirects.
- **Recommendation: as above.**

**Q8. Full hub export (#214).** One streamed NDJSON file, `{ format: "16bit.hub-export", version: 1 }` first, then the D71 template, items with values and external keys, links (a relation into a hub the exporter can't see listed by ID only), revisions with causes, comments with reactions. Hub admins only, under their row-level security. No import in M7: restore is the database backup (Q9). **Recommendation: yes, export only.**

**Q9. Backup and restore docs (#215).** A `docs/OPERATIONS.md`: `pg_dump -Fc` on a schedule (a CronJob in the `production` overlay writing to a volume or bucket you choose), restore into a fresh database then migrate, and a restore drill. The team stack's commands stay as they are. **Recommendation: yes;** the bucket is your choice at deploy time.

**Q10. OIDC (#216, #337, #339).** Gated: authentication. Authorization code with PKCE through `openid-client` (current release, pinned), one provider set by `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, off by default. Invite-only stays, and no account is created: the identity maps to an account by its external login (`sub`, through 0018's column). Failing that, by email only when the provider says it is verified and the account has no external login yet; that first sign-in stores `sub`, and later ones match by `sub` alone. #337's operator command attaches an external login; #339's `/v1/me` says `password`, `trusted-header` or `oidc`. Tests run against a small test provider started in CI. **Recommendation: yes.**

**Q11. Load test.** k6 (pinned) in CI only, against the `kind` cluster: a 2,000-task project hub, 15 agents patching and claiming, 50 people reading views and the feed. Pass: p95 within the existing budgets, no errors, and throughput with 3 pods at least 2.5 times that with 1 pod. Never run locally. **Recommendation: yes;** the 2.5 times is yours to change.

**Q12. E2E sharding.** Three shards in a matrix with a merged HTML report, plus the `budgets` project in its own job. New specs for every gap above, webhooks (a receiver inside the test), export, OIDC and the deployed image (a smoke spec run against kind). **Recommendation: yes.**

**Q13. Held items.** The core-docs batch rides in M7-01 if you said yes to it; BLD-60 joins wave 1; BLD-14 stays unscheduled.

## Tasks

### Gate batch (maintainer review)

**M7-01 M7 contracts and migration 0022** (backend, needs-human). Webhook, webhook delivery and rate-limit bucket tables, with row-level security; webhook and export shapes in `packages/core`; the OIDC config and the sign-in method on `/v1/me`; ROLES rows for webhooks and export; ARCHITECTURE and DECISIONS entries for Q2, Q4, Q5 and Q7. One PR, reviewed, then your yes.

### Backend

- **M7-02 Several pods** (Q5, Q6): the Postgres rate limiter, `trustProxy`, #338's keys, `DATABASE_POOL_MAX`, the two probes, the request log. Depends on M7-01.
- **M7-03 Webhooks API and delivery** (Q7). Depends on M7-01.
- **M7-04 Full hub export** (#214, Q8). Depends on M7-01.
- **M7-05 OIDC** (#216, #337, #339, Q10). Depends on M7-01.
- **BLD-60** time-zone grouping.

### Frontend and design system

- **M7-06 Webhooks UI** under hub settings: list, create with the secret shown once, pause, delete, the delivery log (design-system builds any new kit part first). Depends on M7-03.
- **M7-07 Sign-in with OIDC** button when configured, and export in hub settings. Depends on M7-04 and M7-05.

### Infra

- **M7-08 Manifests** (Q3): `deploy/` base and overlays, validated in CI with `kubectl apply --dry-run=server` against kind.
- **M7-09 Deploy pipeline** (Q1, Q4): on `main`, build, load into kind, migrate, roll out, smoke test. Depends on M7-08.
- **M7-10 Production target** (Q1a, Q2): image push, GitHub environment, self-hosted runner or kubeconfig. Gated (CI secrets, deployment). Only if Q1 is (a) or (c).
- **M7-11 Backup CronJob and `docs/OPERATIONS.md`** (#215, Q9).

### QA

- **M7-12 E2E sharding and the coverage gaps** (Q12).
- **M7-13 Load test** (Q11). Depends on M7-02 and M7-09.

### Lead

- **M7-14 M7 report.**

## Sequence (3 agents at a time)

- **Wave 0:** you answer Q1 to Q13; M7-01 is built and merged after your yes.
- **Wave 1** (no dependency on M7-01, can start with the answers): M7-08 (infra), M7-12 (QA), BLD-60 (backend).
- **Wave 2:** M7-02, then M7-03; M7-09 after M7-08; M7-04 and M7-05 as backend frees up.
- **Wave 3:** M7-06 and M7-07 (frontend); M7-11 (infra); M7-13 once M7-02 and M7-09 are in.
- **Wave 4, the exit run:** a merge to `main` rolls out with no manual step and the load test passes at 1 and 3 pods. Then M7-10 if you chose a real cluster, which needs your hands for the secrets.
- **Wave 5:** the M7 report, then stop for you.

## Deferred

- Hub import from an export, and export across a whole workspace.
- A metrics endpoint, tracing, dashboards and alerts.
- An event or automation engine (D23), and notifications or email over webhooks.
- Read replicas, caching, sharding (Later in ROADMAP).
- A shared in-flight limit and socket cap across pods.
- GitHub sign-in (D74).
