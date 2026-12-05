# 16bit.info

A shared workspace that people and AI agents both read and write.

16bit.info stores structured items in **hubs**, serves them through a fast API (HTTP and MCP), and shows them in a real-time dashboard. An agent's tools and a person's dashboard look at the same data, so whatever an agent writes is visible to the team at once.

> Status: pre-alpha. The repository currently holds the product brief, the roadmap, and the agent team setup. Milestone M0 ("first look") is in progress. See [docs/ROADMAP.md](docs/ROADMAP.md).

## Concepts

| Term | Meaning |
|---|---|
| Workspace | The account boundary. People and agents are members of a workspace. |
| Hub | A top-level folder. A hub is a self-contained domain with its own permissions, attributes, and ID prefix. |
| Folder | A container of items inside a hub. Each folder opens on a root view. |
| Item | A record in exactly one folder. Its values are keyed by attribute. |
| Attribute | A typed field (text, number, select, relation, and so on) defined per hub. |
| View | A tree of blocks (table, board, chart, text, and so on) that presents items. |

## Running it locally

You need Node.js 26 (see `.nvmrc`), pnpm 12, and either Docker or a Postgres you run yourself.

```sh
pnpm install
docker compose up -d db   # Postgres 18 on 127.0.0.1:55432
pnpm seed                 # demo workspaces, hubs, items, and people who can sign in
pnpm seed:large           # optional: a 50,000-item folder in a `large` workspace
pnpm seed:large --project # optional: a 2,000-task project hub in the `large` workspace
pnpm dev                  # migrations, then the API on :3000 and the web app on :5173
```

On its first run `pnpm dev` copies `.env.example` to `.env`. Every variable is documented there.

If your `.env` predates row-level security (#44), copy `MIGRATION_DATABASE_URL` and the new `DATABASE_URL` from `.env.example`: the API now connects as its own role and refuses to serve as the owner of the tables.

The dashboard asks you to sign in. `pnpm seed` creates these people, all with the password `16bit-dev-password`. **Development only:** the password is public, so never run the seed against a database anyone else can reach. As a backstop, when `NODE_ENV=production` this password is refused at sign-in, as the password of a new account accepting an invite, and by `pnpm account:reset-password`, unless `ALLOW_DEV_PASSWORD=1` is set; only `compose.yaml` sets it, for its local stack.

| Email | Pixel Works (`demo`) | Acme Studio (`acme`) |
|---|---|---|
| `owner@example.com` | owner, hub admin of every hub | owner, hub admin of every hub |
| `mina@example.com` | admin: hub admin of Support, editor of Product and Launch, no grant on the rest | |
| `leo@example.com` | member: editor of Product and Launch, commenter on Support, viewer of Design | |
| `ivy@example.com` | viewer: Product and Launch (her editor grant on Launch acts as viewer) | |
| `noor@example.com` | finance: viewer of Support | |
| `sam@example.com` | | finance: viewer of Operations |

On its first run, `pnpm seed` also creates an agent key (Triage bot, editor of Product in Pixel Works) and prints its secret once; send it as `Authorization: Bearer <secret>`. Later runs don't show it again: revoke the key and make a new one through the API if you lose it. The Launch hub has an attribute of every M1 type. The Parcel Tracker hub (M4) is the project home and "my work" mockups as real root views over sample data, with sprint dates relative to the seed day: Sara, Tomas, Kofi, Priya and Lena (`sara@example.com` and so on) edit it, Ivy views it, and its agent key (qa-agent, editor) is written once to `e2e/.auth/parcel-agent-key.json`, which git ignores (`SEED_AGENT_KEY_FILE` moves it); where that file can't be written, as in the container image, the secret is printed once instead, like Triage bot's. A view a hub admin edits is never overwritten by a later run, but a view reset through the API is stored again by the next run (unlike deleted items, attributes and hubs, which stay deleted).

The M0 development key and the anonymous dev owner are gone (D41 retired in #51). If your `.env` still sets `DEV_API_KEY`, `DEV_PRINCIPAL_ID` or `DEV_ANONYMOUS_*`, delete them; nothing reads them.

**Only Docker.** `docker compose up --build` builds the image and starts the whole stack: Postgres, migrations, then the API and the built dashboard on http://localhost:8080 (`APP_PORT` changes the port). No Node.js needed. Load demo data with `docker compose run --rm migrate node src/seed.ts --force` (the `migrate` service, because it connects as the owner of the tables and the app never does; `--force` because the image runs with `NODE_ENV=production`; this database is your local one). Then sign in as one of the people above. The seed's password is public, so the port stays bound to 127.0.0.1, and compose sets `ALLOW_DEV_PASSWORD=1` so the production-mode image accepts it. Never set that variable on a deployment. This stack is for trying the app; for working on it, use `pnpm dev`.

**MCP.** The API serves its tools to agents at `POST /mcp` (Streamable HTTP, D87): `http://127.0.0.1:3000/mcp` under `pnpm dev`, `http://localhost:8080/mcp` for the compose stack. It takes an agent key only, as `Authorization: Bearer <secret>`, and lists the tools for that key's hub. For Claude Code, from the repository root, with the qa-agent key from `e2e/.auth/parcel-agent-key.json`:

```sh
claude mcp add --transport http parcel http://127.0.0.1:3000/mcp \
  --header "Authorization: Bearer $(node -p "require('./e2e/.auth/parcel-agent-key.json').secret")"
```

Other clients take the same URL and header. `/mcp` answers only `Host` values in `MCP_ALLOWED_HOSTS` (by default `localhost`, `127.0.0.1` and `[::1]` on the API's port; compose sets port 8080), so use one of those names, and it refuses a browser page from another origin.

**Without Docker.** Create a database in your own Postgres, set `MIGRATION_DATABASE_URL` (a user that may create tables and roles) and `DATABASE_URL` (the API's login role) in `.env` (or export them in your shell, which takes precedence), and run `pnpm dev`. `pnpm db:migrate` creates the API's role from `DATABASE_URL` if it does not exist.

| Command | What it does |
|---|---|
| `pnpm dev` | Waits for Postgres, runs migrations, starts the API and the web dev server. Ctrl-C stops both. |
| `pnpm db:migrate` | Runs migrations only. |
| `pnpm seed` | Runs migrations, then loads two demo workspaces whose hubs cover every size-meter step (0 to 1,200 items), the people above with their hub grants, one agent key (secret printed on the first run only), and a Launch hub with every M1 attribute type. Safe to run again: nothing is duplicated, and existing rows are left as they are, except that the dev owner is made owner again and hub admin of every seeded hub (owners see nothing inside a hub without a grant, D45), and seeded people without an account (from an M0 database) are linked to theirs. Grants are added only where a person has none, and a password you reset is kept. Each hub's first text attribute is its title (D50), set only on a hub nobody has edited in settings, so a title you change or clear stays. Refuses to run when `NODE_ENV=production` unless you pass `--force`. |
| `pnpm seed:large` | Runs migrations, then creates a `large` workspace owned by `owner@example.com` with a Large hub (prefix `LRG`) whose folder "All items" holds 50,000 items: an attribute of every M1 type, six of them indexed, deterministic values, relations to earlier items, and one revision per item. Takes about ten seconds. Safe to run again: only items never created before are added, so items you delete stay deleted, and attributes or options you delete are left out. With the hub deleted nothing is written. With `--project` it instead adds "Parcel Tracker at scale" (prefix `PTS`) to the same workspace: the Parcel Tracker shape and both root views with 2,000 generated tasks, for the aggregate and view-data budgets. Refuses `NODE_ENV=production` unless you pass `--force`. |
| `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build` | The checks CI runs. `pnpm test` needs Postgres at `MIGRATION_DATABASE_URL`; API integration tests create and drop a throwaway database there, and run the API as the role in `DATABASE_URL`. `pnpm test` leaves out the API's timing budgets (`BUDGET_TESTS` in `apps/api/vitest.config.ts`); CI runs them alone afterwards with `pnpm test:budgets`. Don't run that locally: it seeds 50,000 items. |
| `pnpm account:reset-password <email>` | The operator's password reset (D42); the API has none. In a terminal it generates a password and prints it once; with a password piped on stdin (`echo 'new password' \| pnpm account:reset-password <email>`) it sets that one. Ends every session of the account. Refuses the seeds' development password when `NODE_ENV=production`, unless `ALLOW_DEV_PASSWORD=1`. |
| `pnpm e2e` | Playwright end-to-end tests in `e2e`, also run in CI. Needs a migrated and seeded database (`pnpm seed`, and `pnpm seed:large` for the large-folder spec). Reuses a running `pnpm dev`, or starts the API and web app itself. Signs each seeded person in once before the specs run; specs default to the owner's session. The role-matrix specs in `e2e/tests/roles` act as each seeded person, invite people of their own (removed again when a test ends), create and revoke their own agent keys, and create hubs named `Zz e2e …`, which stay because M1 cannot delete hubs. One-time setup: `pnpm --filter @16bit/e2e exec playwright install chromium`. If port 5173 is taken, set `E2E_WEB_PORT`; set `E2E_BASE_URL` to test an app that is already running elsewhere. The timing budgets (`budgets` project, D61) run against the production build: the suite builds the web app and serves it from a second API process on port 3001 (`E2E_BUILT_PORT`), or from `E2E_BUDGETS_BASE_URL` when set. So do the `production` project's specs (`*-production.spec.ts`). The build and that server happen only when a run includes `budgets` or `production` (`pnpm e2e --project chromium` skips both), and every such run builds afresh: the suite refuses to start if something already listens on the built port, rather than measure an older build. Each test creates its own items, in the seeded workspaces. The API servers the suite starts allow 10,000 sign-ins and invite acceptances per IP per 15 minutes (`SIGN_IN_LIMIT_PER_IP`, default 100), counted in Postgres and shared by every server on the database (D107); a reused `pnpm dev` keeps the default unless `.env` sets it, so set it there before several runs in a row. |
| `docker compose up --build` | Builds the image and runs the whole stack on :8080. |
| `docker compose down` | Stops Postgres (and the app, if running). Add `-v` to delete its data. |

### The team stack

The team builds 16bit.info from a hub inside 16bit.info itself (D89 to D91). That hub lives in its own local stack, apart from everything above: compose project `16bit-team` (`compose.team.yaml`), its own volume `team-db-data` and database `sixteenbit_team`, the app on http://127.0.0.1:8090, the database not published at all. `pnpm dev` migrates its database on start, so an unmerged migration in a worktree must never reach the hub the team works from. The team stack is built only from `origin/main`, its passwords are its own (gitignored `.env.team`), it has no `ALLOW_DEV_PASSWORD`, and its containers are capped at 2 CPUs and 3 GB.

```sh
pnpm team:up                 # fetch origin/main, back up, build and start the team stack
pnpm team:owner <email>      # once: the maintainer's account, owner of the `team` workspace
pnpm team:seed --dry-run     # what the import would create and change
pnpm team:seed               # open GitHub issues into the Build hub (needs gh)
pnpm build-hub:keys          # one agent key per role into .env.build-hub
```

Run them from the main checkout: they refuse a worktree, and the compose file they use is the one in `.worktrees/team-build` (at `origin/main`, like the image), not your checkout's. Every command but `team:up` refuses that worktree when `git status --porcelain` there is not empty, or when its HEAD is a commit `origin/main` (as last fetched) does not have; `pnpm team:up` resets it. Every team command runs its database work inside the team stack's own `migrate` container (`docker compose -p 16bit-team run --rm migrate ...`), which refuses to run unless `current_database()` is `sixteenbit_team`. None of them reads `.env`. The dev seeds refuse `sixteenbit_team` in turn.

| Command | What it does |
|---|---|
| `pnpm team:up` | Creates `.env.team` with random passwords on the first run. Fetches `origin/main` into a clean detached worktree `.worktrees/team-build` (never your checkout), backs up the team database if it has one, then builds the image from that worktree and starts the stack. Fails closed: if there is data and the backup fails, nothing is rebuilt. |
| `pnpm team:backup` | `pg_dump -Fc` of the whole team database into `backups/team-<time>.dump` (gitignored, mode 0600: it holds key hashes and sessions). The lead runs it at the end of every sprint pass. |
| `pnpm team:restore <file>` | **Deletes the team data** and restores the backup in its place. Only on the maintainer's yes: it asks you to type the workspace name (or take it piped in, `echo '<name>' | node scripts/team.ts restore <file>`; when stdin ends before a name, as from Claude Code's `!` prompt, it stops with nothing changed and says so), takes a fresh backup first (and stops if that fails), stops the app, restores into a freshly made database, runs migrations, and starts the app. |
| `pnpm team:owner <email> [--name <name>]` | Creates the maintainer's account in the team database, owner of the `team` workspace. Prompts twice for the password, which goes to the container on stdin. Needs a real terminal: with stdin piped or closed (Claude Code's `!` prompt, for example) it refuses up front and says to run `node scripts/team.ts owner <email>` in one. Runs once; it never changes an existing account (to reset a password, run `account:reset-password` in the team migrate container). |
| `pnpm team:seed [--dry-run] [--no-fetch]` | Fetches the open issues with `gh issue list` on the host into `backups/issues/issues.json` (the only folder the container sees, read-only), then builds the Build hub (Tasks, Sprints, and a views-only Board it opens on) and imports them as the importer agent "GitHub import". Each task is keyed by its issue number and each sprint by its milestone, so a re-run updates instead of duplicating. Stage, role, sprint, the flag and Depends on come from GitHub only when a task is created; after that a re-run updates only Title and Issue, and never writes what the hub has changed or emptied. Sprints are imported without a Start: the lead sets Start when a sprint opens and End when it closes, and the Board shows the open sprint with the latest Start. A task deleted in the hub stays deleted. `--dry-run` lists what it would create and change and writes nothing; `--no-fetch` reuses the last fetched file. |
| `pnpm build-hub:keys [role ...]` | Creates or rotates the editor agent keys of `lead`, `backend`, `frontend`, `design-system`, `infra`, `qa` and `reviewer` on the Build hub (all of them, or the ones named), into the gitignored `.env.build-hub` (mode 0600; names in `.env.build-hub.example`). A rotated key stops working at once. The secrets are never printed. |

An agent reaches its role's server at `http://127.0.0.1:8090/mcp` with `"headersHelper": "node scripts/build-hub-headers.ts <role>"`, which prints only that role's `Authorization` header from `.env.build-hub` and reads it again on every call, so a rotated key is picked up without a restart. Start Claude Code at the repository root of the main checkout, where `.env.build-hub` lives. The lead's server, `build-lead`, is in `.mcp.json`; each file in `.claude/agents/` declares its own role's server inline. Claude Code asks once to approve the project server, and loads the agent files' servers only once the folder is trusted. The per-role keys are hygiene, not a security boundary: every key is an editor of this one hub (D28).

### Installing Node.js and pnpm

Install Node.js 26 with a version manager that reads `.nvmrc` (`fnm use`, `nvm use`) or with `brew install node@26`. `pnpm install` refuses older versions.

Install pnpm with its standalone installer, which needs no Node.js and does not go through corepack:

```sh
curl -fsSL https://get.pnpm.io/install.sh | env PNPM_VERSION=12.21.0 sh -
```

Open a new shell, then check that `pnpm -v` prints `12.21.0`. If `pnpm` fails with a missing `bin/pnpm.cjs` or another module error, an older corepack or npm shim is earlier on your `PATH`: run `which -a pnpm`, then remove that shim (`corepack disable pnpm`, or `npm uninstall -g pnpm`).

## How this repository is built

A team of Claude Code subagents builds 16bit.info, coordinated by a lead session and reviewed by the maintainer. The approach is described in [docs/WORKFLOW.md](docs/WORKFLOW.md). Since M5 the team's backlog lives in the Build hub, inside 16bit.info itself (see "The team stack" above); code review stays on GitHub pull requests.

## Documentation

- [docs/PRODUCT.md](docs/PRODUCT.md): what the product is and who it is for
- [docs/DECISIONS.md](docs/DECISIONS.md): decisions already made, with reasons
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): stack, data model, API, delivery
- [docs/OPERATIONS.md](docs/OPERATIONS.md): running a deployment, probes, logs and metrics, backup and restore
- [docs/DESIGN.md](docs/DESIGN.md): design system rules and tokens
- [docs/ROADMAP.md](docs/ROADMAP.md): milestones and exit criteria
- [docs/WORKFLOW.md](docs/WORKFLOW.md): how the agent team collaborates

## Contributing

Issues and pull requests are welcome. Only the maintainer merges. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence and name

The code is licensed under [Apache 2.0](LICENSE). The name "16bit.info" and the logo are not covered by that licence. Forks must use a different name. See [TRADEMARK.md](TRADEMARK.md).
