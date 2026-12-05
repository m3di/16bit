# Roles and permissions

The role matrix. It applies D25 to D28. The API enforces it through one function in `packages/core`, and row-level security in Postgres enforces it again underneath. A change to this file is a gated change.

## Principals

- A **person** signs in with email and password and gets a session (D42). Behind a login gateway (D72), a person may instead be signed in by the gateway on every request, as the account whose external login the gateway sends. No account is created for an unknown login: an account the gateway signs in without a password is created, and joins workspaces, only through invites bound to its login (D43). Both ways give the same principal, with the same rights.
- An **agent key** is a bearer token. Each key is its own principal of kind `agent`, with workspace role `member` and exactly one hub grant (D28, D47). Being an agent removes every workspace action, whatever the role says.

Both kinds are principals and go through the same checks (D25).

## Two layers

1. The **workspace role** sets *what* someone can do in the workspace.
2. A **hub grant** sets *where*. Without a grant on a hub, a principal sees nothing inside it: no folders, attributes or items (D27). Owners and admins see the names of all hubs in the hub list; everyone else sees only the hubs they hold a grant on. **The grant rule binds owners and admins too:** they can grant themselves access to any hub (recorded in `access_log`, D48), but until they do, everything inside the hub returns 404 to them. The hub list marks such hubs as "no access". From M2, owners and admins can self-grant from the dashboard's "no access" hub card as well as through the API.

A person's **effective hub role** is their hub grant, capped by their workspace role:

| Workspace role | Highest effective hub role |
|---|---|
| owner, admin, member | as granted |
| viewer, finance | viewer |

## Workspace actions

| Action | owner | admin | member | viewer | finance | agent key |
|---|---|---|---|---|---|---|
| See the workspace and its member list | ✓ | ✓ | ✓ | ✓ | ✓ | — |
| See the names of every hub | ✓ | ✓ | — | — | — | — |
| See hubs they hold a grant on | ✓ | ✓ | ✓ | ✓ | ✓ | its one hub |
| Invite members and change their roles | ✓ | ✓ ¹ | — | — | — | — |
| Create a hub (the creator becomes its hub admin) | ✓ | ✓ | — | — | — | — |
| Grant or revoke access on any hub | ✓ | ✓ ¹ | — | — | — | — |
| List who holds a grant on any hub (names and hub roles only, nothing inside the hub) | ✓ | ✓ | — | — | — | — |
| Create agent keys on a hub they hold a grant on, up to their own hub role ² | ✓ | ✓ | — | — | — | — |
| List the agent keys of a hub they hold a grant on (same people as create) | ✓ | ✓ | — | — | — | — |
| Revoke any agent key in the workspace | ✓ | ✓ | — | — | — | — |
| Billing (no billing exists yet) | ✓ | — | — | — | ✓ | — |
| Delete an empty hub they hold a grant on (D52) | ✓ | ✓ | — | — | — | — |
| Remove a member (revokes their grants in this workspace and expires the unused invites they created; agent keys they created stay until revoked) | ✓ | ✓ ¹ | — | — | — | — |
| Rename or delete the workspace | ✓ | — | — | — | — | — |

¹ An admin cannot change, remove or create an owner, and cannot set, change or revoke an owner's hub grants. An admin also cannot delete a hub an owner holds a grant on (D52). An admin cannot end an owner-role invite, except one whose creator has been removed: an owner or admin may end that one, as removing a member expires the invites they created (#130). There is always at least one owner.

² Owners and admins must hold a grant on a hub (self-granting if needed, D45) before creating keys for it, so no key is made for a hub its creator can't see. Revoking needs no grant: it reveals nothing inside the hub.

## Hub actions (by effective hub role)

| Action | hub admin | editor | commenter | viewer |
|---|---|---|---|---|
| Describe the hub, read and query items, read root views and their data | ✓ | ✓ | ✓ | ✓ |
| Create, edit and delete items | ✓ | ✓ | — | — |
| Read comments, reactions and activity (D95) | ✓ | ✓ | ✓ | ✓ |
| Comment, and react to comments | ✓ | ✓ | ✓ | — |
| Edit or delete one's own comment | ✓ | ✓ | ✓ | — |
| Delete anyone's comment (it stays as a tombstone, D94) | ✓ | — | — | — |
| Rename the hub, manage folders and attributes | ✓ | — | — | — |
| Edit root views (compose, save, reset; D78) | ✓ | — | — | — |
| List who holds a grant on this hub | ✓ | — | — | — |
| Grant or revoke access on this hub | ✓ ³ | — | — | — |
| Create and revoke agent keys for this hub | ✓ | — | — | — |
| List the agent keys of this hub | ✓ | — | — | — |
| Manage the hub's webhooks (list, create, pause, resume, rotate, delete) and read their delivery log ⁴ | ✓ | — | — | — |
| Export the whole hub: items, links, history and comments (D110) | ✓ | — | — | — |

³ A hub admin can grant any hub role, including hub admin, to others. They cannot change or revoke their own grant, or the grant of a workspace owner or admin.

⁴ A webhook delivers as one hub admin of its hub, `deliversAs` (D109): its creator, then whoever resumed it last. Each delivery carries only what that principal can read, under row-level security, as `/changes` would answer them. When that principal stops being a hub admin of the hub, or is removed, the webhook pauses itself; another hub admin resumes it and becomes its `deliversAs`. A webhook's signing secret is shown once, on create and on rotate, and no read returns it.

## Agent keys

- Scoped to one hub, with role `editor`, `commenter` or `viewer`. Never `hub admin` (D28).
- A key's role is at most its creator's effective hub role on that hub (least privilege). An owner holding a viewer grant can only create viewer keys.
- They can never manage members, grants, keys, folders, attributes, root views or webhooks, never export a hub, and never touch billing.
- They see their own workspace's ID, name and creation date (every path needs the ID), never its member list.
- Shown once when created and stored hashed. They can be revoked, and an optional expiry date can be set. Creating or revoking a key is recorded in `access_log`.
- Writes are recorded with the key's principal as `updated_by`.
- A key's name and kind are shown to readers of items it acted on, commented on, was mentioned in, or is an actor value of (D106). That is how "qa-agent · Agent" appears on an item; listing a hub's agent keys stays with hub admins.
- In the other direction, a key sees the names and kinds of the people and agents who did so on items of its hub (comment, activity and mention responses, and the single-item read), though never the member list.
- Mentions reveal names. Anyone who can comment on a hub (commenter and above, agent keys with a commenter or editor grant included) can mention any active principal of the workspace by ID. The comment response then names every principal it mentions (D106), so whoever knows a principal's ID learns that principal's name and kind by mentioning it. Before M6 only editors could do this, through actor values. An unknown or removed ID is refused, the same 422 `invalid_mention` for both, so a mention also confirms that an ID is an active principal (D97). Neither reveals the member list or who holds a grant, and IDs are not secret.

## Relations across hubs

A relation attribute can point outside its hub only when that attribute allows it (D11). Creating one that targets another hub needs at least viewer access on the target hub, and the target is fixed once created (D51). Even then, a principal sees a linked item only if they could read it directly: otherwise the link shows as "no access", never its values.

Backlinks list only items you can read; others are counted, never named.

## Passwords

There is no password reset in the API. The installation operator resets a password with a CLI command (D42). An account made through the login gateway has no password, and password sign-in to it gets the same 401 as a wrong password (D72).

## Not yet

- Folder grants that narrow a hub grant (D27). The model allows them; they wait until after M2 (D54).
- Billing.
- Passing a session or key from one principal to another.

## Answers to errors

- Not signed in, or a bad or revoked key: 401.
- Signed in but the role doesn't allow the action: 403.
- A hub, folder or item the principal has no grant for: **404, not 403**, so hidden things can't be probed.
