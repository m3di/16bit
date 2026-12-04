# Sprint 8 backlog: running as a team's shared memory

The initial plan for M7. Once the maintainer has answered the questions, each entry becomes a task in the Build hub (`create_item` in `build-tasks`, D90). From then on the Build hub is the source of truth, and this file is not edited.

**Direction (maintainer, 2026-12-04):** M7 makes 16bit ready to run inside an organization as the place where its people's agents keep work state: the current state of the code, open items, problems, plans and coordination. That organization's tracker keeps top-level tasks and human conversation. The first deployment is the maintainer's company; its specifics (cluster, identity service, conventions) live in that deployment's own private repository, not here (D62: use cases are layers on top). This plan covers only what 16bit itself needs, in general form:
- **People sign in through a login gateway and join automatically.** Every member of the organization reads and writes general knowledge, and some hubs are restricted.
- **Agents sign in through the organization's OAuth server,** act for their person, and stay traceable and observable.
- **Structure is shared and changed together.** Folders, attributes and views are shared like items, any change to them is visible to everyone, and the shape follows written rules kept as data.
- **It runs in Kubernetes:** probes, logs and metrics.
- The UI is good for now. A separate, focused UI pass comes later.

The hardening and deployment plan first proposed in this PR (sharding, a load test, webhooks, export, OIDC) moves to M8.

**What exists today** (checked against `main` at dfaf321):
- **Gateway sign-in (D72):** a login header, trusted only from an allowlist of proxy addresses. It is invite-only: an unknown login gets no account (D43). Accounts may have an external login (0018). Accounts have an email (D46).
- **Access:** a hub shows nothing without a grant per principal (D27, D45). Only hub admins manage folders, attributes and root views (ROLES). Folder grants are deferred (D54).
- **Agents:** each agent key is its own principal with exactly one hub grant (D28, D47), created by an owner or admin. `/mcp` accepts only agent keys (D87), keys spanning hubs are ruled out (D74), and the MCP tools work on the key's one hub.
- **History:** item writes carry causes (D63), and access changes go to `access_log` (D48). Changes to folders, attributes and views are in no history a member can read.
- **Operations:** `/health` (`SELECT 1`) is the only probe. Fastify runs with `logger: false`. There is no metrics endpoint, and the pool is fixed at 10. The sign-in rate limiter is in memory. Sessions, MCP and the feed already work across pods. The last migration is `0021`.

## Questions for the maintainer

Each has a recommendation.

**Q1. Gateway-only deployments.**
- A setting turns password sign-in off. Operator password reset stays for break-glass access.
- The docs say a gateway must overwrite the login header, and that only the gateway may reach the app.
- **Recommendation:** yes.

**Q2. Gateway identity.**
- The gateway may send a stable numeric or opaque user ID beside the login name (`TRUSTED_ID_HEADER`). 16bit stores it as the account's external identity, since login names can change, and shows the login as the name.
- Email becomes optional for accounts created through a gateway.
- **Recommendation:** yes. This is a contract change and a migration.

**Q3. Joining and open knowledge.**
- **Auto-join:** with `GATEWAY_AUTO_JOIN=<workspace>`, a first sign-in through the gateway creates the account and makes it a `member` of that workspace. This amends D43 for gateway sign-in only, and only when the operator turns it on.
- **Open hubs:** a hub can be marked open. Every member of the workspace then has an implicit editor role on it, without a grant row. Viewers and finance stay capped as today. A hub that isn't open keeps explicit grants, which is the restriction. D27 and D45 are amended.
- Restricted folders wait for folder grants (D54).
- **Recommendation:** yes. ROLES, auth and row-level security are gated.

**Q4. Agents through an external OAuth server.**
- **Discovery:** 16bit serves `/.well-known/oauth-protected-resource/mcp` naming the configured authorization server (`OAUTH_ISSUER`). An MCP client that gets a 401 from `/mcp` follows it, gets a token for 16bit's resource (RFC 8707), and the person approves once.
- **Verification:** 16bit checks the token by introspection (RFC 7662) at the server, with its own client credentials, and caches the answer for up to 60 seconds. It accepts only tokens whose audience is 16bit and refuses everything else. Agent keys keep working unchanged.
- **Delegated agent principals:** each grant becomes its own principal, named "<client name> for <person>", kind `agent`, linked to the person (`on_behalf_of`). It has the person's hub access, capped at editor, and no workspace actions (D28's limit on the blast radius, kept in spirit). A `write` scope is needed for writes.
- **Traceable and observable:**
  - every write names the delegated principal and carries a cause;
  - connecting and disconnecting go to `access_log`;
  - `last_used_at` is kept;
  - a "Connected agents" page lists your agents and disconnects one at once;
  - request logs and metrics name the principal kind and client.
- **Across hubs:** delegated agents work in every hub their person can see, so the MCP tools gain a hub argument and a `list_hubs` tool.
- This amends D28, D47, D74 and D87, and ARCHITECTURE gains an "external OAuth" section.
- **Recommendation:** yes, with introspection rather than JWTs, since introspection keeps the server's instant revocation.

**Q5. Structure changed by editors, with history.**
- **Editors may:** add and rename folders and attributes, add select options, mark an attribute required, and create and edit root views.
- **Only hub admins may:** do anything that loses data (D51's removals, deleting folders or attributes, D52), and manage access.
- **Every structural change is recorded** with its actor and cause (D63's shape) in a structure history that everyone on the hub can read, in the UI and through MCP.
- **Recommendation:** yes. This is a ROLES change and a migration.

**Q6. Rules for the structure are data, not code (D62).**
- 16bit adds no rule engine. An organization keeps its rules as items in a hub it chooses.
- 16bit's MCP server instructions are configurable (`MCP_INSTRUCTIONS`, or a hub setting naming a "conventions" hub), so every agent is told where the rules are before it writes.
- **Recommendation:** yes. A general rule engine is not planned (D23).

**Q7. Operations.**
- `/health/live` and `/health/ready`.
- A JSON request log: route, status, duration, principal and client. Never bodies, tokens or emails.
- `/metrics` in Prometheus format: requests and MCP tool calls by tool, principal kind and status.
- `DATABASE_POOL_MAX`.
- Migrations stay compatible with the previous release for one deploy (expand, then contract). This is a new ARCHITECTURE rule, since pods of two releases overlap during a rollout.
- **Recommendation:** yes.

**Q8. Held items.** The core-docs batch rides in M7-01 if you said yes to it. BLD-60 joins wave 1. BLD-14 stays unscheduled.

## Tasks

### Gate batch (maintainer review)

**M7-01 Contracts, migration 0022, ROLES and decisions** (backend, needs-human). Q1 to Q6 in one PR, reviewed, then your yes.

### Backend

- **M7-02 Operations** (Q7). It can start before M7-01.
- **M7-03 Gateway auto-join, identity and open hubs** (Q1 to Q3). Depends on M7-01.
- **M7-04 External OAuth on `/mcp`** and delegated principals (Q4), tested against a small fake authorization server in CI. Depends on M7-01.
- **M7-05 Structure rights and history** (Q5). Depends on M7-01.
- **M7-06 Configurable MCP instructions** (Q6).
- **BLD-60**, the time-zone grouping.

### Frontend

- **M7-07** The Connected agents page and the hub's structure history, from kit parts that already exist. Depends on M7-04 and M7-05.

### QA and lead

- **M7-08 End-to-end:**
  - gateway sign-in with auto-join;
  - open and closed hubs;
  - a delegated agent through the fake server: connect, write, disconnect, and the history naming it;
  - an editor's structure change and its history.
- **M7-09** The M7 report.

## Sequence (3 agents at a time)

- **Wave 0:** you answer the questions. M7-01 is built, then merged after your yes.
- **Wave 1:** M7-02, BLD-60 and M7-06, then M7-03.
- **Wave 2:** M7-04 and M7-05, then M7-07.
- **Wave 3:** M7-08, then a release the first deployment can run.
- **Wave 4:** the M7 report.

## Exit

Behind a login gateway, every member of an organization is signed in on first visit and reads and writes its open hubs. An agent that gets a token from the organization's OAuth server connects to `/mcp` with one approval and works across its person's hubs. Every write and every structural change says which agent made it, for whom, and why.

## Moved to M8

- End-to-end sharding and coverage for every major function (D35).
- A load test and horizontal scaling under load.
- The Postgres rate limiter, and the in-flight limit and socket caps shared across pods.
- Signed webhooks (D23), full hub export (#214), and backup and restore docs (#215).
- OIDC (#216), #337 and #339.
- A personal space for one's own views. Folder grants (D54).
- The focused UI pass.
