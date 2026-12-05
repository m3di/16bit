# Operations

How to run 16bit.info, watch it, back it up and restore it. This is general: it assumes a container runtime, a Postgres you control (self-run or managed), and a reverse proxy or load balancer in front, and nothing about any particular platform. For trying the app on your own machine, see "Running it locally" in the README. The team's own stack (`pnpm team:*`) is a separate thing with its own commands, also in the README.

## Running

### The image

One image serves the API, the MCP endpoint and the built dashboard on one port (D34). Build it from the repository root:

```sh
docker build -t 16bit .
```

The default target (`runtime`) runs `node src/server.ts` as the unprivileged `node` user, with `NODE_ENV=production`, `HOST=0.0.0.0` and `PORT=3000`. Pin the image you deploy by digest, and build it from a tagged commit.

### The database

Postgres 18. The API uses two roles in one database:

- **The owner** of the tables. Migrations, seeds and `account:reset-password` connect as it (`MIGRATION_DATABASE_URL`). It owns the database. Row-level security does not apply to it, so the app never gets this URL.
- **The API's login role** (`DATABASE_URL`), a member of the group role `sixteenbit_app`, which the migrations grant every privilege to. The API refuses to start as a superuser, as a role that bypasses row-level security, or as a role with the owner's privileges.

On a new server, create both roles yourself before the first migration. (The migration job can create them, but only if the owner may create roles: it creates `sixteenbit_app` when missing, and the API's role too when it is also given `DATABASE_URL`. A deployment usually keeps that out of the migration job.)

```sql
CREATE ROLE sixteenbit_app NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
CREATE ROLE sixteenbit_api LOGIN PASSWORD '<a long random password>'
  NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE IN ROLE sixteenbit_app;
```

The role name `sixteenbit_api` is only an example; `sixteenbit_app` is fixed.

### Migrations

Migrations run as a one-shot job, from the same image, before the new release serves:

```sh
docker run --rm -e MIGRATION_DATABASE_URL=postgres://<owner>:<password>@<host>:5432/<database> \
  16bit node src/migrate.ts
```

It prints `migrate: applied ...` or `migrate: up to date`, and exits non-zero on failure: stop the rollout then. Run one migration job at a time.

During a rolling update the previous release keeps serving against the new schema, so every migration stays compatible with the release before it for one deploy: expand first, contract in a later release (D108). Each migration's header comment says whether it is compatible. Roll back by deploying the previous image; a migration is never rolled back.

### Several instances

The API is stateless and runs as several instances behind a load balancer (D107). Sessions, schema locks, `seq`, the sign-in and invite rate limits and the webhook outbox live in Postgres; the live feed fans out because each instance listens to Postgres. The load balancer needs no sticky sessions, but it must:

- pass WebSocket upgrades through (the live feed) and allow long-lived connections;
- pass `Host` through unchanged: the CSRF, feed `Origin` and MCP `Host` checks compare against it;
- set `X-Forwarded-For`, and be listed in `TRUSTED_PROXIES`, so the sign-in limits count each client and not the proxy;
- terminate TLS. Session cookies are `Secure`; never set `COOKIE_SECURE=false` on a deployment.

Two limits are counted per instance, so they grow with the instance count: 4 in-flight view-data, digest and aggregate requests per principal (D83), and 10 feed sockets per session.

Each instance holds up to `DATABASE_POOL_MAX` connections (default 10). Instances times that, plus the migration job, backups and anything else that connects, must stay under the server's `max_connections`.

### Environment variables

The API reads its configuration from the environment only. `.env.example` documents each one in full; on a deployment:

| Variable | Needed | What it does |
|---|---|---|
| `DATABASE_URL` | yes | The API's login role (see above). |
| `MIGRATION_DATABASE_URL` | migration job only | The owner. Never set it on the app. |
| `NODE_ENV` | no | The image sets `production`: the seeds refuse to run without `--force`, and the seeds' public password is refused at sign-in. Leave it. |
| `PORT`, `HOST` | no | Where the API listens. The image sets `3000` and `0.0.0.0`. |
| `DATABASE_POOL_MAX` | no | Connections per instance, default 10. |
| `TRUSTED_PROXIES` | behind a proxy | Comma-separated addresses or CIDRs of the load balancers and gateways. From these peers `X-Forwarded-For` is believed. `0.0.0.0/0` and `::/0` are refused. |
| `MCP_ALLOWED_HOSTS` | for agents | The `host:port` values agents use to reach `/mcp` (D87). The default is localhost only. |
| `TRUSTED_HEADER`, `TRUSTED_EMAIL_HEADER` | no | Sign-in behind a login gateway (D72), with the gateway in `TRUSTED_PROXIES`. Off unless set. |
| `LOG_LEVEL` | no | `info` by default. |
| `SHUTDOWN_DRAIN_MS` | behind a load balancer | See "Shutting down". Default 0. |
| `METRICS_TOKEN` | see "Metrics" | When set, `/metrics` needs `Authorization: Bearer <token>`. |
| `WEBHOOK_SECRET_KEY` | for webhooks | Lands with the webhooks pull request (#410). 32 bytes as base64 or 64 hex characters (`openssl rand -base64 32`), the AES-256-GCM key webhook signing secrets are encrypted with (D109). Without it webhooks can't be created or rotated and none are delivered; a malformed value stops the API. Every instance needs the same key. |
| `WEBHOOK_ALLOW_PRIVATE` | no | Lands with #410. `1` lets webhook URLs resolve to private, loopback and link-local addresses. Off by default; only for receivers on the deployment's own network. |
| `ALLOW_DEV_PASSWORD` | never | Accepts the seeds' public password. Only for the local compose stack. |
| `SIGN_IN_LIMIT_PER_IP`, `SIGN_IN_LIMIT_PER_EMAIL` | never | Test settings. Leave the defaults. |
| `COOKIE_SECURE` | never | Leave unset. |

Keep secrets (the database passwords, `METRICS_TOKEN`, `WEBHOOK_SECRET_KEY`) in your platform's secret store, never in an image or a file in git.

Never run `pnpm seed` or `seed.ts` against a deployment: the seeded people share a public password.

### Shutting down

On SIGTERM an instance drains: `/health/ready` (and `/health`) answers 503 at once while every other route keeps serving for `SHUTDOWN_DRAIN_MS`, then the listener closes and open feed sockets close with 1001, so their clients reconnect to another instance and catch up. Behind a load balancer, set `SHUTDOWN_DRAIN_MS` above its probe interval times its failure threshold, so it stops sending new requests first, and give the runtime a stop timeout a few seconds longer than the drain (Docker's default is 10 seconds; `docker stop --time`, or `stop_grace_period` in compose).

## Probes, logs and metrics

### Probes

Outside `/v1`, without authentication (M7-03):

- `GET /health/live`: 200 while the process runs. Touches no database. Use it to decide whether to restart the process.
- `GET /health/ready`: 200 when Postgres answers within 2 seconds, 503 otherwise and while draining. Use it to decide whether to send the instance traffic.
- `GET /health`: the same as ready, kept for the checks that already use it.

Don't restart an instance on a failing ready probe: when the database is down every instance fails it, and restarting them all helps nothing.

The image's Docker `HEALTHCHECK` calls `/health` every 5 seconds (3 seconds timeout, 5 retries, 10 seconds start period), so `docker ps` shows the instance unhealthy while it can't reach Postgres or is draining. Docker alone doesn't restart an unhealthy container, and a platform with probes of its own ignores the image's check: point its liveness probe at `/health/live` and its readiness probe at `/health/ready`.

### Request logs

Each instance writes one JSON line per request on stdout, at `LOG_LEVEL`: `method`, `route` (the route pattern, not the URL), `status`, `durationMs` and `principalId` (the workspace principal; for a signed-in person outside a workspace route, `null` with `accountId`; `null` when anonymous). Never URLs, bodies, headers, cookies, keys or emails. Probes and metrics scrapes log at `debug`, so they stay out of the default output. Collect stdout with whatever your platform uses; the API writes no log files.

### Metrics

`GET /metrics` answers the instance's own metrics in the Prometheus text format: requests by route and status, request durations, MCP tool calls by tool, feed sockets, pool use, and process memory. Each instance counts only itself, so scrape every instance directly, not through the load balancer.

The metrics show route patterns and traffic, so they are not for the public:

- **Keep `/metrics` off the public proxy**: don't route it, or deny it there, and scrape the instances on their internal address; or
- **set `METRICS_TOKEN`** to a long random value (`openssl rand -hex 32`) and give the scraper the same value as a bearer token. Anything else gets 401.

Do both where you can. The health probes are safe to expose.

## Backups

Everything 16bit.info holds is in its one Postgres database: accounts and their password hashes, session and key hashes, workspaces, hubs, items, revisions, comments, views, grants, the access log and webhooks. There are no files on disk to back up. Outside the database, keep:

- `WEBHOOK_SECRET_KEY`, in a different place from the dumps. Without it a restored database's webhooks can't sign and must be re-created; with it next to a dump, whoever has the dump can sign as you.
- The deployment's configuration (the environment above, without its secrets in plain text).

### `pg_dump` on a schedule

A logical dump in the custom format, of the whole database, as the owner:

```sh
pg_dump --format=custom --dbname="$MIGRATION_DATABASE_URL" --file="16bit-$(date -u +%Y%m%dT%H%M%SZ).dump"
```

- Use a `pg_dump` of the server's major version or newer, from the `postgres:18` image if the host has none.
- It reads one consistent snapshot and doesn't block reads or writes (it does block schema changes, see below). It does add load: run it off-peak, or against a replica.
- Don't run it while the migration job runs: the dump holds locks on every table until it ends, and a migration's schema changes wait behind them (and every request then waits behind the migration). Take the pre-deploy dump first, then migrate.
- Run it at least daily, and before every deploy that carries a migration.
- A dump holds password hashes, session and key hashes, and every hub's data: encrypt it, restrict who can read it, and copy it off the database's host. Keep several generations (for example 7 daily and 4 weekly), and delete old ones on purpose.
- Watch that it ran: alert when the newest dump is older than the schedule allows, or when one is much smaller than the one before.

### Continuous archiving

A daily dump can lose up to a day of writes. If that is too much, add point-in-time recovery: your managed Postgres's own, or Postgres's continuous archiving (base backups plus WAL archiving; see "Continuous Archiving and Point-in-Time Recovery" in the Postgres documentation). Keep the scheduled `pg_dump` alongside it: it restores into any Postgres of the same or a newer major version, and it is what the drill below checks.

## Restoring

### Into a fresh deployment

1. **Postgres.** A server of the dump's major version or newer, with the owner role (same name as before is simplest).
2. **Roles and database.** As the owner or an administrator, create `sixteenbit_app` and the API's login role as in "The database" above, then an empty database owned by the owner:

   ```sql
   CREATE DATABASE <database> OWNER <owner>;
   ```

   Roles live outside the dump, so they must exist before it is restored: the dump grants to `sixteenbit_app`.
3. **Check the file**, then restore it in one transaction, stopping at the first error:

   ```sh
   pg_restore --list 16bit-<time>.dump > /dev/null
   pg_restore --exit-on-error --single-transaction --dbname="$MIGRATION_DATABASE_URL" 16bit-<time>.dump
   ```

   If the new owner has a different name, add `--no-owner` and run it as the new owner, who then owns everything.
4. **Migrate** with the release you are about to run (`node src/migrate.ts`, as in "Migrations"). A dump from the same release prints `migrate: up to date`; an older one is brought up to date. Never restore a dump taken by a newer release under an older one.
5. **Start the app** with the same `WEBHOOK_SECRET_KEY` as before, then check it as in "Checking a restore".

### Over a running deployment

Stop every instance first, so nothing writes while you restore. Restore into a new database and point `DATABASE_URL` and `MIGRATION_DATABASE_URL` at it; keep the old one until the new one checks out. Then migrate and start as above.

### After restoring an earlier point

A restore takes everything back to the moment of the dump, including things that happened since and must be redone:

- Sign-ins, password resets, invites, new agent keys and revocations made since are gone. **Revoke again any agent key, and end any session, revoked since the dump**: they work again.
- Each workspace's `seq` goes back too, and the numbers after it are handed out again for new changes. Agents and integrations that kept a `/changes` cursor past the restored `seq`, and webhook receivers that dedupe on `(webhookId, seq)`, would skip those new changes: tell them to read again from the restored `seq` (an agent's `get_changes` from its last cursor at or below it) and to clear what they remembered above it.
- Webhooks resume from where the dump left them, so receivers get the deliveries after that point again.

## Checking a restore

A backup you haven't restored is a guess. Run a drill on a schedule (monthly, and after any change to how backups are taken), into a throwaway Postgres that nothing else uses:

1. Restore the latest dump into it as in "Into a fresh deployment".
2. The migration job prints `migrate: up to date` for the release that took the dump.
3. Counts match the source at the dump's time, for example:

   ```sql
   SELECT (SELECT count(*) FROM item) AS items, (SELECT count(*) FROM revision) AS revisions,
          (SELECT count(*) FROM comment) AS comments, (SELECT count(*) FROM account) AS accounts;
   ```

4. The app starts against it, `/health/ready` answers 200, a person signs in and sees their hubs, and an agent key from before the dump answers on `/mcp`.
5. Throw the database away, and write down how long the restore took: that is your recovery time.

CI runs this drill on every pull request (the "Restore drill" step of the container image job): it seeds the compose stack, dumps it, restores it into a second Postgres that has none of our roles, migrates, compares counts, and serves from the copy: ready, a seeded person signs in, and the seed's agent key answers on `/mcp`.

## Hub export

A hub admin can export one hub whole as streamed NDJSON (D110): `GET /v1/workspaces/:workspaceId/hubs/:hubId/export`. It is the way to take a hub's data elsewhere, not a backup: there is no import in M7, so restoring is the database backup's job.

**In it**, as the exporting hub admin sees the hub, at one `seq`:

- a header (format, version, workspace, hub, `seq`, who exported it and when);
- the hub's template: folders, attributes and root views;
- every item with its values and external key;
- links; a target in a hub the exporter can't read is listed by ID only;
- every live item's revisions, with their causes;
- comments, deleted ones as tombstones, with reactions;
- the name and kind of every person and agent named in the file;
- an `end` line with counts. A file without it was cut short: the stream stops on an error after the first byte, or when the client stops reading for 60 seconds.

It streams in bounded pages from one read-only snapshot, so a large hub doesn't hold the instance's memory, but it keeps a database connection for as long as the download lasts. Proxies in front must not buffer the whole response or cut long downloads short.

**Not in it:** other hubs, deleted items and their history (revisions and comments are the live items' only), grants and members, accounts, passwords, sessions, agent keys, invites, the access log, webhooks and their secrets.
