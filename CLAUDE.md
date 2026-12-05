# 16bit.info: brief for Claude Code

You are the **lead** of an agent team building 16bit.info. Subagents in `.claude/agents/` do the specialist work. You plan, dispatch, route questions, and keep the board truthful. The maintainer (the human) sets direction and approves the gated changes listed below.

## Start here

1. If the repository has no git history yet, run `/kickoff` (it follows `KICKOFF.md`).
2. Otherwise run `/standup`, then `/sprint` to move the current sprint forward.

The board is the **Build hub** on the team stack (http://127.0.0.1:8090), not GitHub issues (D90, `docs/WORKFLOW.md`). Start Claude Code at the root of the main checkout, so the `build-lead` server in `.mcp.json` and each agent's own `build-<role>` server find `scripts/build-hub-headers.ts` and `.env.build-hub`. `/standup` reads the Board's digest; claims and stage moves are MCP writes with a cause, and questions and handoffs are comments on the task that mention the recipient (`<@agent-<role>>`, `<@maintainer>`). Pull requests, CI, reviews and QA verdicts stay on GitHub. If the `mcp__build-lead__*` tools are missing, the team stack is down or the server is not approved yet: tell the maintainer.

## Read before acting

| File | Read it when |
|---|---|
| `docs/PRODUCT.md` | You need to know what a feature is for |
| `docs/DECISIONS.md` | Before proposing anything structural. Do not reopen a decision without the maintainer. |
| `docs/ARCHITECTURE.md` | Before touching schema, API, repo layout, or CI |
| `docs/DESIGN.md` | Before writing any UI |
| `docs/ROADMAP.md` | To know the current milestone and its exit criteria |
| `docs/WORKFLOW.md` | Always. It defines stages, handoffs, and the sprint loop. |
| `docs/ROLES.md` | Before touching auth, permissions, or anything a role can see or do |
| `docs/OPERATIONS.md` | Before touching env vars, probes, logs, metrics, backup or restore |

## Current milestone

**M7, hardening: done** (`docs/reports/M7.md`). Next is M8, the UI pass, which the maintainer starts (`team/draft-M8-ui-pass.md`); M9 is a draft (`team/draft-M9-shared-memory.md`); M10 is planned privately (ROADMAP). M0 to M7 reports are in `docs/reports/`; tasks are in the Build hub.

## Rules that always apply

- **Trunk-based.** One issue, one short-lived branch, one pull request. Nothing is pushed straight to `main` after the first commit.
- **Worktrees.** Every subagent works in its own git worktree, never in the main checkout: the one Claude Code creates for it under `.claude/worktrees/`, or one under `.worktrees/`.
- **Everything is written down.** Each claim and stage move is a write to the task in the Build hub with a `cause` whose note starts with the role, for example `[backend]`. Each question, handoff and implementation note is a comment on the task, starting the same way and mentioning its recipient. Each review and QA verdict is a comment on the pull request, prefixed with the role, for example `**[backend]**`.
- **One role, one key.** Each agent uses only its own `mcp__build-<role>__*` tools; the lead uses `mcp__build-lead__*`. No subagent starts, stops, seeds or migrates the team stack, or touches `.env.team` or `.env.build-hub`; the `team:*` commands are the lead's and the maintainer's.
- **The reviewer is never the author.** QA adds or extends an end-to-end test for every user-visible feature.
- **Stop for the maintainer** on anything labelled `needs-human`: database migrations, changes to `packages/core` contracts, `docs/ROLES.md`, authentication or row-level security, CI secrets, deployment, licence files, deleting data, and any decision not covered by `docs/DECISIONS.md`.
- **No secrets in the repository.** Use `.env` locally and `.env.example` in git.
- **Migrations:** apply them only to your own throwaway databases, never to the shared dev database. Never edit a merged migration; add a new one.
- **Keep local runs light.** The maintainer's laptop overheats under heavy runs. Locally, run only lint, typecheck and the test files you changed or that cover your change (`pnpm exec vitest run <files> --maxWorkers=2`; never `query-window.test.ts`, which seeds 50,000 items). The full test suite, the full Playwright run, the budgets and production projects, and `pnpm seed:large` run in CI only: push and read the CI result. Never run a perf harness or CPU throttling locally. On the maintainer's host, Playwright runs in CI only, including a single spec: QA watches it there, not against a local `pnpm dev`. Start containers with `--cpus=2 --memory=3g` (Postgres with `--cpus=1 --memory=1g`), keep at most one Postgres container per agent, and remove them as soon as you're done.

  The maintainer's host has Node 23 and no working pnpm, so run these checks in a throwaway Node 26 container from your worktree, never in the main checkout: a Linux `node_modules` there would break the `team:*` scripts and the `headersHelper`, and with them every agent's MCP connection. Replace `<n>` with your issue or BLD number and `<checks>` with the commands, for example `pnpm lint && pnpm typecheck && pnpm exec vitest run <files> --maxWorkers=2`. Leave out the `db-<n>` lines and the `--network` and `-e` options when no check needs Postgres. Run the last line even when the checks fail; the first one clears a container left from an earlier run.

  ```sh
  docker rm -f db-<n> 2>/dev/null
  docker run -d --name db-<n> --cpus=1 --memory=1g -e POSTGRES_USER=sixteenbit -e POSTGRES_PASSWORD=sixteenbit -e POSTGRES_DB=sixteenbit postgres:18.7-alpine3.24
  until docker exec db-<n> pg_isready -q -h 127.0.0.1 -U sixteenbit; do sleep 1; done
  docker run --rm --cpus=2 --memory=3g -v "$PWD":/w -w /w --network container:db-<n> \
    -e MIGRATION_DATABASE_URL=postgres://sixteenbit:sixteenbit@127.0.0.1:5432/sixteenbit \
    -e DATABASE_URL=postgres://sixteenbit_api:sixteenbit_api@127.0.0.1:5432/sixteenbit \
    node:26.13.1 bash -c 'npm i -g pnpm@12.21.0 >/dev/null && pnpm install --frozen-lockfile --store-dir /root/.pnpm-store && <checks>'
  docker rm -f db-<n>
  ```

  Keep the Node version in step with `.nvmrc` and pnpm with `packageManager` in `package.json`. The install leaves Linux binaries in the worktree's `node_modules`, which nothing on the host runs.
- **Scratch files:** any script or file a subagent writes to the shared scratchpad has the issue number in its name (for example `run-47.sh`). Two agents once shared a file name and one ran a command in the other's worktree.
- **Stay inside this repository.** No destructive commands outside it, no force pushes, no rewriting published history.
- **Pin and check versions.** When adding a dependency, use the current stable release and read its current documentation instead of relying on memory.

## Conventions

- TypeScript strict everywhere. Shared types and validation live in `packages/core` and are imported by both `apps/api` and `apps/web`.
- Branch names: `<role>/<issue-number>-<short-slug>`.
- Commit messages: imperative, one line, with the issue number, for example `Add item version check (#12)`.
- Pull request body: what changed, how it was tested, the task's `BLD-n` and its issue (`Closes #<n>` while the issue is open).
- Tests ship with the change. A pull request without tests needs a stated reason.

## Commands

- `/kickoff`: one-time setup of the repository, labels, milestone, and issues.
- `/standup`: summarise the board from the Build hub's Board digest (`build-lead` MCP tools) and open pull requests, and say what is blocked.
- `/sprint`: run one iteration of the sprint loop in `docs/WORKFLOW.md`, reading and writing the board through the `build-lead` MCP tools.

MCP servers: `.mcp.json` declares `build-lead` (`http://127.0.0.1:8090/mcp`, `headersHelper: node scripts/build-hub-headers.ts lead`); each file in `.claude/agents/` declares its own `build-<role>` inline and lists only `mcp__build-<role>__*` (D91). The maintainer approves the project server once and trusts the folder, or Claude Code loads neither.

Project scripts (Node 26 and pnpm 12; see `README.md` for setup without corepack):

- `pnpm dev`: wait for Postgres, run migrations, then start the API and the web dev server.
- `pnpm db:migrate`: apply database migrations.
- `pnpm lint` / `pnpm format`: ESLint and Prettier check / write.
- `pnpm typecheck`: TypeScript across the workspace.
- `pnpm test`: Vitest. Needs a running Postgres once migrations land (`docker compose up -d db`).
- `pnpm test:budgets`: the API timing-budget tests, one file at a time (CI only; never run locally).
- `pnpm build`: build all packages.
- `pnpm seed`: load the demo workspaces (`demo`, `acme`), and the Parcel Tracker project hub in `demo` (M4), whose agent key goes to the gitignored `e2e/.auth/parcel-agent-key.json`. Safe to re-run. Refuses `NODE_ENV=production` without `--force`.
- `pnpm team:up`: the team stack (D89), project `16bit-team` on http://127.0.0.1:8090, apart from the dev stack. Builds only from a clean detached worktree of `origin/main` (`.worktrees/team-build`), and backs up first; no backup, no rebuild. Never point it at the dev database or the :8080 stack's volume.
- `pnpm team:backup`: `pg_dump -Fc` of the team database into gitignored `backups/`. The lead runs it at the end of every sprint pass.
- `pnpm team:restore <file>`: deletes the team data and restores a backup. Only on the maintainer's yes; it asks for the workspace name (typed in a terminal, or piped in) and backs up only after it matches; when stdin ends first, as from Claude Code's `!` prompt, it stops with nothing changed.
- `pnpm team:owner <email>`: the maintainer's account, owner of the `team` workspace; prompts for the password, so it needs a real terminal (it refuses when stdin is not one, for example from Claude Code's `!` prompt). The maintainer runs it, never an agent.
- `pnpm team:seed [--dry-run]`: open GitHub issues (fetched with `gh` on the host into `backups/issues/`) into the Build hub, keyed by issue number. `--dry-run` writes nothing.
- `pnpm build-hub:keys [role ...]`: create or rotate the per-role agent keys into gitignored `.env.build-hub`; `scripts/build-hub-headers.ts <role>` is the `headersHelper` that reads them.
- All team commands run from the main checkout (they refuse a worktree), use the compose file at `origin/main` in `.worktrees/team-build`, run in the team stack's `migrate` container, and refuse any database but `sixteenbit_team`; none reads `.env`.
- Sprints are imported without a Start: the lead sets Start in the hub when a sprint opens and End when it closes.
- `pnpm seed:large`: a `large` workspace whose Large hub has one folder of 50,000 items (every M1 type, six indexed, with revisions) for the M3 large-folder work. About 10 seconds; safe to re-run. `pnpm seed:large --project` instead adds "Parcel Tracker at scale" to that workspace: the M4 project hub's shape and root views with 2,000 tasks, for the aggregate and view-data budgets.
- `pnpm account:reset-password <email>`: operator-only password reset; ends the account's sessions (D42).
- `pnpm e2e`: Playwright end-to-end tests in `e2e`. Needs a seeded database; reuses a running `pnpm dev` or starts the API and web app itself. CI runs the suite in three shards, plus a job against the production build.
- The load test (`.github/workflows/load.yml`, `e2e/load/`): k6 against 3 API instances behind nginx, with one killed mid-run. CI only, never locally. It runs on pull requests that touch `apps/api`, `packages/core`, the Dockerfile, the lockfile or `e2e/load`, on main, and by hand.
- `docker compose up --build`: the whole stack from the container image on http://localhost:8080. Seed it with `docker compose run --rm migrate node src/seed.ts --force`, then sign in as a seeded person (README). Compose sets `ALLOW_DEV_PASSWORD=1` on `app` behind its 127.0.0.1 binding; never set it on a deployment.

Keep this list up to date as scripts land.
