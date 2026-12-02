# Sprint 7 backlog: communication

The initial plan for M6. Once the maintainer has answered the questions, each new entry becomes a task in the Build hub (`create_item` in `build-tasks`, D90), with a GitHub issue only where its acceptance criteria don't fit a cause note. From then on the Build hub is the source of truth, and this file is not edited.

**Sprint goal:** people and agents talk on items. An item gets comments with mentions and reactions, a long-form description (the document block), and one activity stream of its changes and comments. Search reaches rich text and comments. The item page becomes the "task" mockup (`design/mockups/Task.dc.html`) over real data, and the team moves its discussion from GitHub into comments on Build hub tasks. The last part of M6 is run that way: agents hand work to each other through comments (the M6 exit in `docs/ROADMAP.md`).

**What exists today** (checked against `main` at b7beb34):
- **No comment storage.** ARCHITECTURE's data model lists `comment (workspace_id, id, item_id, parent_id, author, body jsonb, at)` and `document (workspace_id, item_id, attribute_id, content jsonb, version)`, but they are only the target. No migration creates either. The last migration is `0019_hidden_neighbours`, so M6's is 0020.
- **Permissions already know about comments.** `packages/core/src/roles.ts` has `comment.create`, allowed from commenter up (D26). `docs/ROLES.md` has the row "Comment (when comments exist)". Agent keys can be commenters (D47). Nothing calls the action yet.
- **Rich text already exists, and so does its editor.**
  - `rich_text` is an attribute type since M1 (D44). Its value is ProseMirror JSON in `item.values`, over a closed node set (`packages/core/src/attribute-types/rich-text-doc.ts`): paragraph, h3 and h4, lists, code block, hard break, and the marks bold, italic, code and link (http, https, mailto). It is capped at 64 KiB and 14 levels.
  - Core already has `richTextPlainText` and `richTextToMarkdown`. The digest renders a rich text value as one line.
  - The web app has `RichTextEditor` and `RichTextView` (#48), built on Tiptap 3.34.0 (`@tiptap/*`, pinned in `apps/web/package.json`). The editor keeps the reader's draft on a conflict (#223). `RichTextView` drops anything outside the node set before rendering and uses no `v-html`.
  - So "rich text with the document block" is mostly presentation: a long-form place for a rich text attribute, plus mentions inside comment bodies.
- **History and causes exist.** `GET /items/:itemId/revisions` lists an item's revisions newest first, with causes (D63). The item page shows them in `HistoryBlock.vue`. No MCP tool reads an item's history.
- **The feed and `/changes` carry only item changes** (`changeSchema` in `packages/core/src/feed.ts`). Both are read from `revision`, by the workspace counter `next_revision_seq`. `workspace_guard` lets only principals with editor rank or higher (`rls_hubs(3)`) take that number.
- **The block registry has the 11 M4 blocks** (`BLOCK_TYPES` in `packages/core/src/views.ts`). D15 lists document, comments and activity, and D77 deferred them. The item page (`apps/web/src/views/item/`) is a fixed page, not a root view: title, fields, details, backlinks and history.
- **Search (D70)** reads only `text` attributes, by `ILIKE` with no index (`apps/api/src/search.ts`). There is no search UI.
- **The MCP server** has 18 tools (D88). None of them comments.
- **The team discusses on GitHub** (D90, `docs/WORKFLOW.md`, "Where the team talks"):
  - questions between roles are PR comments;
  - long acceptance criteria go in a GitHub issue linked from the task;
  - a question to the maintainer is a cause note plus "Needs maintainer".
- **The Build hub has no long-text attribute.** Hub-owned fields are set only on create (#344), so adding one to the existing hub is a change of its own.
- **The mockup:** `Task.dc.html` shows these parts:
  - a breadcrumb and title;
  - a "Stages" strip (Development, Pull request, QA, Release, each with a dated status);
  - a Description in rich text;
  - flat Comments, each with an avatar, name, an "Agent" tag, a date and the body, where a mention is a link (Tomas);
  - reaction pills with a pixel icon and a count. Two kinds appear: "Agree" (a tick) and "Seen" (eyes);
  - an "Add a comment" box with a Comment button;
  - Details, Pull request and QA field groups, with a pass/fail bar for test cases;
  - "Assignment history" in generated sentences ("Sara handed QA to qa-agent").

**Already decided for M6:**
- **Maintainer, 2026-12-02:** go for M6, planned first, with its contracts and migration brought as one gated batch (the M5 report's question 3).
- **Maintainer, 2026-12-02, the rest of the M5 report:** the parts built without a mockup (template export and import, the freshness UI) are fine as they are; the sprint-6 follow-ups (BLD-31, BLD-33, BLD-34, BLD-36, BLD-27 = #340, BLD-30 = #349, and BLD-37 found since) finish first and are in progress; the stray `.pnpm-store/` and the old worktrees are removed. Any follow-up not merged when wave 1 starts joins wave 1.

## Questions for the maintainer

Each **Decide** is a choice the plan can't make alone. The answers are recorded as D93 onward (Q14).

**Q1. Where comments live (D9, D58).** **Decide:** comments get their own table, not revisions, and share the workspace's revision counter.
- **Why not revisions:** a revision takes the item's next `version` (`UNIQUE (workspace_id, item_id, version)`). A comment written as a revision would bump the version, so every comment would turn someone's open edit, or an agent's `patch_item`, into a 409. Comments are not item values (PRODUCT: "Comments hang on items").
- **Migration 0020, table `comment`:**
  - `(workspace_id, id, hub_id, item_id, seq, changed_seq, author, body jsonb, body_text text, created_at, edited_at, deleted_at, deleted_by, client_mutation_id)`, with the primary key `(workspace_id, id)`.
  - Foreign keys to `item` (`ON DELETE CASCADE`, see Q2) and `principal`.
  - Indexes `(workspace_id, item_id, seq)` and `(workspace_id, changed_seq)`.
  - `client_mutation_id` is unique per workspace and author, as on `revision` (D59).
- **One counter:** `seq` is taken from `workspace.next_revision_seq` when the comment is created and never changes. It is the comment's place among the item's changes (Q7). `changed_seq` takes a new number on every edit, delete or reaction (Q6), and it is what the feed reads (Q4).
  - So clients and agents keep one `after`, and D58's high-water rule holds unchanged: nothing below the counter can appear later.
  - The cost: `workspace_guard` must let commenters (`rls_hubs(2)`) take the number. That is an RLS change, so it is gated. Comment writes also queue on the workspace row with item writes, which is fine at D75's tens of writes a minute.
- **Flat, no replies.** The mockup is flat, and a handoff needs a mention (Q5), not a thread. ARCHITECTURE's `parent_id` is dropped. One level of replies can be added later without a data change to existing rows.
- **Body:** the rich text node set plus a `mention` node (Q5), at most 16 KiB of JSON and 10 levels of nesting, and not empty. `body_text` is the plain text, written by the API from core's `richTextPlainText`, for search (Q10).
- **Creating one:** `clientMutationId` and `cause` are not needed on a comment, which is itself the "why". `clientMutationId` is accepted for safe retries (D59). An agent's retry after a dropped connection must not post twice.

**Q2. Editing and deleting (D9, D52).** **Decide:**
- **Edit:** only the author edits, at any time. The comment shows "edited" with `edited_at`. No edit history is kept: the comment table is not the append-only log, and D9 stays about items. *Not sure:* if you want edits on the record, the alternative is a small `comment_edit` log, which is more migration for little use at D75's sizes.
- **Delete:** the author, or a hub admin (moderation), may delete. The row stays as a tombstone: `body` and `body_text` are cleared, `deleted_at` and `deleted_by` are set, and its mentions and reactions are deleted. The list shows "Comment deleted" in its place, so the conversation still reads in order. Agents are never hub admins (D28), so an agent deletes only its own comments.
- **Deleting the item** deletes its comments, by cascade. A deleted item's history is already unreadable (M3), so its comments would be too. This is deleting data, so it is named here for your yes. The alternative is to keep them unreadable, as revisions are.

**Q3. Who may do what (ROLES.md, D26, gated).** **Decide:** amend the hub actions table:

| Action | hub admin | editor | commenter | viewer |
|---|---|---|---|---|
| Read comments, reactions and activity | ✓ | ✓ | ✓ | ✓ |
| Comment, and react to comments | ✓ | ✓ | ✓ | — |
| Edit or delete one's own comment | ✓ | ✓ | ✓ | — |
| Delete anyone's comment | ✓ | — | — | — |

- **Core:** gains `comment.react`, `comment.editOwn` and `comment.delete` (own, or any for a hub admin) beside `comment.create`.
- **RLS on `comment`, `comment_mention` and `comment_reaction`:**
  - reading needs `rls_hubs(1)` on the comment's `hub_id`;
  - inserting needs `rls_hubs(2)`, with the item in that hub;
  - updating your own needs `rls_hubs(2)`; updating anyone's (a delete) needs `rls_hubs(4)`;
  - there is no `DELETE` grant, since deletes are tombstones.
- **A lost grant:** a principal who lost their grant keeps their comments, as their revisions stay. A removed member's comments show their name, as history does (0007).

**Q4. Comments on the feed and `/changes` (D57, D58).** **Decide:** a comment change is a second kind of change in the same messages.
- **Contract:** `feed.ts` gains `commentChangeSchema` `{ seq, hubId, itemId, commentId, comment: Comment | null }`, as the comment is now, collapsed per comment like items. `changesMessageSchema` and the `/changes` response gain `comments: CommentChange[]` beside `changes`.
- **Reading:** `readChanges` reads `comment` rows by `changed_seq` in the same range it examines in `revision`, under the same row-level security, so the scan cap, the high-water mark and `resync` past 1,000 count both kinds together.
- **Who sees what:** `clientMutationId` goes back only to the author, as on items. A reaction is a comment change (its counts changed), so a reader's open page updates live.
- **Comment shape** (`packages/core/src/comment.ts`): `{ id, itemId, hubId, seq, author, body | null, markdown | null, createdAt, editedAt?, deletedAt?, deletedBy?, reactions }`.
  - `markdown` is `richTextToMarkdown` of the body, with mentions written `<@principal-id>`, so an agent reads a comment without walking ProseMirror JSON.
  - `reactions` is `[{ kind, by: principalId[] }]`; see Q6.

**Q5. Mentions.** **Decide:** a mention is a node in a comment body, findable by query, with no notification system.
- **The node:** `{ type: "mention", attrs: { id } }`, inline, allowed in comment bodies only, not in rich text attributes. That keeps the M1 type contract unchanged. The label is never stored: the reader's app shows the principal's current name.
- **Who can be mentioned:** any active principal of the workspace, person or agent, checked the way an actor value is checked (ARCHITECTURE, type contract). Unknown and removed IDs are the same 422 `invalid_mention`. At most 20 mentions per comment.
  - Mentioning someone without a grant on the hub is allowed and does nothing: they can't read it.
  - Checking "holds a grant here" would let a commenter list who holds grants, which ROLES keeps for hub admins.
- **Storage:** `comment_mention (workspace_id, principal_id, seq, comment_id, hub_id)`, primary key in that order, so "mentions of me after `seq`" is one index range. It is written with the comment and replaced on edit.
- **Reading:** `GET /v1/workspaces/:w/mentions?after=&limit=` lists the caller's own mentions, oldest first, as comments with their `itemId`, under row-level security, with a high-water `seq` like `/changes`. It is the agent's inbox (the `list_mentions` tool, Q11).
- **Not in M6:**
  - no notifications, email, unread counts or inbox UI;
  - a person sees a mention when they open the item, and the mention is shown in `--ink` with the link border (DESIGN, links);
  - PRODUCT doesn't ask for notifications, and webhooks (D23) are M7.
- **The composer's picker** offers:
  - the workspace's people (the member list every person already reads);
  - agents already on this item: authors of its comments and values of its actor attributes;
  - the agent's typed ID, which works anyway.

  ROLES keeps the list of a hub's agent keys for hub admins, so the picker cannot list every agent of the hub. *Not sure this is enough for people;* a "mentionable agents" read would be a ROLES change.

**Q6. Reactions.** **Decide:** a closed set of the mockup's two, on comments only.
- **Kinds:** `agree` (the tick) and `seen` (the eyes), as pixel icons in the design system. A third kind is a core change later.
- **Storage:** `comment_reaction (workspace_id, comment_id, kind, principal_id, at)`, with the primary key in that order: one of each kind per principal per comment. Adding or removing one is idempotent, takes a new `changed_seq` for the comment, and shows on the feed (Q4).
- **No reactions on items:** the mockup has none, and a task's state belongs in its fields.
- **Routes:** `PUT` and `DELETE /comments/:commentId/reactions/:kind`.

**Q7. The activity stream (D15, D63).** **Decide:** one route merges an item's revisions and comments by `seq`.
- **Route:** `GET /v1/workspaces/:w/items/:itemId/activity?limit=&cursor=&include=`, newest first.
  - Each entry is `{ kind: "revision", ...RevisionEntry }` or `{ kind: "comment", comment }`.
  - `include` is `revisions`, `comments` or both (the default).
  - `limit` is 1 to 100, with a cursor on `seq`, in one snapshot. It is 404 exactly where `GET /items/:itemId` is.
- **Why one route:** since comments share the counter (Q1), it is a merge of two index ranges. An agent then reads a task's whole trail, its claims, stage moves with their causes, and the discussion, in one call (`get_activity`).
- **`/revisions`** stays as it is.
- **Not built:** the mockup's generated sentences ("Sara handed QA to qa-agent"). As with D82, entries read as history does today: who, when, what changed, and why.

**Q8. Rich text and the document block (D44, D15).** **Decide:**
- **No `document` table.** Rich text stays an attribute value in `item.values` (D44), with its version check and history. The document block is a long-form place on the page for one `rich_text` attribute, which the mockup calls "Description". ARCHITECTURE drops the `document` row.
  - *Not sure:* collaborative editing of one description would need a separate store. M6 keeps D60's "keep the reader's draft" on a conflict, which is enough for D75's sizes.
- **Editor:** Tiptap stays, as ARCHITECTURE says.
  - All `@tiptap/*` packages move together from 3.34.0 to **3.35.1**, the current stable line, checked on npm on 2026-12-02.
  - `@tiptap/extension-mention` 3.35.1 is added with its peer `@tiptap/suggestion` 3.35.1. Its peers are pinned to exactly the same version, so the bump is needed anyway.
  - The mention extension stores `id` and an optional `label`. We store only `id` and drop `label` on save (Q5).
  - The docs read were tiptap.dev's Mention page and the npm registry, on 2026-12-02.
- **Sanitising:**
  - The server is the boundary. Core's `richTextDocSchema` (and its comment variant with `mention`) refuses any node, mark or attribute outside the set, link protocols outside http, https and mailto, and the size and depth caps, before anything is stored.
  - The client renders only through `RichTextView`'s components, never `v-html`, and drops unknown nodes.
  - Pasted HTML goes through Tiptap's schema, which keeps only the configured nodes.
  - No HTML is ever stored.

**Q9. The three blocks, and how much of the mockup is built (D15, D77, D82).** **Decide:**
- **Registry:** `BLOCK_TYPES` gains `document` (config `{ attribute }`, a rich text attribute), `comments` (config `{ composer: boolean }`) and `activity` (config `{ include, limit }`, `limit` 5 to 50). All three are data blocks with `bindings: ['item']`, like `fields`, so a root view can show them for a fixed, rule-picked or `$block`-selected item. They count against D77's 20 data blocks.
- **View data** (D83) resolves their item as it does for `fields`. The blocks then read comments and activity through their own routes and refetch on the feed. That keeps view data's 1,000-item and one-snapshot rules unchanged.
- **The digest** (D86) renders:
  - `document` as the attribute's Markdown, cut to 2 KiB;
  - `comments` as the last 5 comments, `- <name>, <date>: <markdown, one line>`;
  - `activity` as its last `limit` entries.

  These are read in the digest's snapshot.
- **The item page** stays a fixed page (no per-folder item template), laid out like the mockup:
  - title;
  - the description, from the first `rich_text` attribute of the folder by position, shown as a document block with the heading "Description" and edited in place, instead of as a field;
  - Comments with reactions and the composer;
  - Details;
  - activity as the right-hand "History", with `include` on revisions, since comments are already shown.

  These are the same components the blocks use. *Not sure:* "first rich text attribute" is a convention like the M1 title stopgap; the alternative is a hub setting "Description attribute" like D50's title, which needs a migration column.
- **Not built, as in D82:**
  - the Stages strip, which needs per-stage dates the model doesn't hold; the Stage select shows in Details;
  - the QA pass/fail bar, which needs a test-case type;
  - the generated history sentences (Q7);
  - "Open test plan".

  The Pull request and QA groups are ordinary attributes in Details.

**Q10. Search over rich text and comments (D70).** **Decide:** extend D70's route, with no new shape and no index.
- **Rich text:** every `rich_text` attribute of the hub is matched by `ILIKE` on its text nodes joined in order (`jsonb_path_query(value, 'strict $.**.text')`, aggregated), so a phrase across bold and plain text still matches.
- **Comments:** an item also matches when one of its comments that isn't deleted matches in `body_text`, under the caller's row-level security.
- **Order:** title matches first, then the most recently updated, as now. A comment match doesn't count as a title match.
- **No index:** a new budget test at 2,000 items with 20,000 comments and 200 rich text values of 8 KiB decides, as #210 did. A trigram index would be its own gated migration (D70).
- **Response:** the response shape is unchanged. An agent that needs the comment calls `list_comments`. *Not sure:* a `matchedIn` hint per item would help agents, but it is a contract change the exit doesn't need.

**Q11. MCP tools (D88).** **Decide:** one tool per route, as D88 says:
- `list_comments` (`itemId`, `limit`, `cursor`; oldest first, as the page reads);
- `add_comment`;
- `edit_comment`;
- `delete_comment`;
- `react` and `unreact`;
- `get_activity`;
- `list_mentions`.

There is no separate `reply` or `mention` tool: a reply is a comment on the same item that mentions its author.
- **Agent-friendly bodies:** `add_comment` and `edit_comment` take `body` as either a rich text document or a plain string.
  - Core's `commentBodyFromText` turns a string into paragraphs (on blank lines) with hard breaks, and turns `<@principal-id>` into a mention node. Nothing else is parsed (no Markdown), so the rule is small and can't surprise.
  - The comment's `markdown` (Q4) writes mentions back as `<@id>`, so an agent reads what it would write.
  - The HTTP route takes the same two forms, so the tool still mirrors the route.
- **Contract:** the tool names, inputs and annotations join `packages/core/src/mcp.ts` (D88):
  - read-only: `list_comments`, `get_activity`, `list_mentions`;
  - destructive: `delete_comment`;
  - idempotent: `react`, `unreact`.

**Q12. What moves from GitHub into the hub (D90).** **Decide:** amend D90. Discussion moves into comments on tasks; the diff and its verdicts stay on GitHub.
- **Moves into the hub:**
  - **The task's description and acceptance criteria:** a new `rich_text` attribute "Description" (`build-description`) on the Build hub. The lead writes it on create. No more GitHub issues just for long criteria (#348's rule ends).
  - **Questions and handoffs between roles:** a comment on the task mentioning the role's principal: `<@agent-frontend> The 409 body is { error, current }; use current to roll back.` The `**[backend → frontend]**` PR convention ends. Every agent comment still starts with `[role]`, since the author's key already says who, and the prefix keeps the PR-era habit readable.
  - **Questions to the maintainer:** a comment mentioning the maintainer's principal, plus "Needs maintainer" with a cause. The lead still brings it to the conversation, since there are no notifications (Q5).
  - **Implementation notes, "what's uncertain" and the subagent's report summary:** a comment on its task when it opens the PR.
  - **The "two channels" practice:** a constraint for a running agent is a comment mentioning it, instead of a PR comment.
- **Stays on GitHub:**
  - pull requests, CI and code review comments (they point at lines of the diff);
  - the reviewer's verdict comment and QA's verdict, as now;
  - the hub keeps recording each verdict line as a cause.
- **How agents find their mail:**
  - a subagent calls `list_mentions` from its last `seq`, and `list_comments` on its task, before it claims;
  - the lead's `/sprint` reads comment changes from `get_changes` and routes any mention of a role that isn't running.
- **The Build hub's new attribute:** it can't be added by the seed to an existing hub (#344's rule) or by an agent (D78). The maintainer adds "Description" (`build-description`, rich text) in hub settings, or the lead asks for a one-off `pnpm team:seed --add-description`. **Decide:** the maintainer adds it by hand in settings, which is one form and no new script, and the attribute ID is then written into WORKFLOW. The UI picks IDs, so WORKFLOW names whatever ID it gets.

**Q13. The exit run (D92's pattern).** **Decide:** a real sprint after the switch (M6-12), held back the way M5 held work back.
- **Held back:** M6-07 (search, backend), M6-10 (blocks in root views and the composer, frontend), and #341 (grouping by a date with time in the reader's time zone, frontend). Plus, if design-system has none left by then, #327 (DataTable tidy-ups).
- **How it runs:** they are worked only through the hub, with these handoffs as comments with mentions:
  - the reviewer's "changes requested" summary to the author;
  - QA's failure to the author;
  - at least one question from frontend to backend about a contract;
  - the lead's dispatch notes.
- **The record:** the M6 report shows each held-back task's activity (`get_activity`): writes, causes and comments in one list.
- **CI:** QA's e2e (M6-13) checks the same handoff against a test hub.

**Q14. Recording the answers.** Q1 to Q13 are recorded in `docs/DECISIONS.md` as D93 onward in the gated PR (M6-01). D15 and D77 are amended (three blocks built), as are D44 and ARCHITECTURE (no `document` table; mention node in comments only), D70 (rich text and comments) and D90 (what moved). `docs/ROLES.md` gains the rows in Q3.

## Issues

### Gate batch (maintainer review)

## M6-01 M6 contracts and migration 0020
- **Role:** backend · **Depends on:** this plan's answers · **Gated (needs-human):** yes, one PR for every contract, the migration and the RLS change, as #205 was in M5.
- **Acceptance:**
  - **Core:**
    - `comment.ts`: the comment shape, create, edit and list bodies, `COMMENT_MAX_BYTES` (16 KiB), the depth cap, `commentBodyFromText`, `REACTION_KINDS = ['agree', 'seen']`, and the mentions and activity query and response shapes;
    - the comment body schema: the rich text set plus `mention`, which `richTextDocSchema` for attributes still refuses;
    - `feed.ts`: `commentChangeSchema`, and `comments` on the `changes` message and the `/changes` response;
    - `roles.ts`: `comment.react`, `comment.editOwn`, `comment.delete`, with the table in Q3 as tests;
    - `views.ts`: `document`, `comments` and `activity` in `BLOCK_TYPES` with their configs and a check that `document.attribute` is rich text;
    - `mcp.ts`: the Q11 tools;
    - `digest.ts` notes the three blocks' rendering.
  - **Migration `0020_comments`:**
    - `comment`, `comment_mention` and `comment_reaction` as in Q1, Q5 and Q6, every key and index leading with `workspace_id`;
    - checks on body size, a tombstone with a null body, and `deleted_by` only with `deleted_at`;
    - RLS per Q3, and grants to `sixteenbit_app`: `SELECT`, `INSERT` and `UPDATE` on chosen columns of `comment`, and `SELECT`, `INSERT` and `DELETE` on the two link tables (a reaction or a mention is removed, never a comment);
    - `workspace_guard` amended so `rls_hubs(2)` may take `next_revision_seq`;
    - the down migration drops all of it and restores the guard.
  - **Tests:**
    - migration up and down on a throwaway database;
    - RLS for each of the four hub roles, an agent and a viewer-capped person;
    - a commenter takes a `seq`, and a viewer can't;
    - a comment on an item in a hidden hub is invisible and can't be inserted.
  - **Docs:**
    - ARCHITECTURE: data model, API rows (comments, reactions, mentions, activity), the `document` row removed, the feed shape;
    - `docs/ROLES.md`: Q3;
    - DECISIONS: D93 onward, with the amendments in Q14.

### Backend

## M6-02 Comments API
- **Role:** backend · **Depends on:** M6-01 · **Gated (needs-human):** no
- **Acceptance:**
  - **Routes:** `GET` and `POST /items/:itemId/comments`, `PATCH /comments/:commentId` (author only), `DELETE /comments/:commentId` (author or hub admin, a tombstone), each through `can()` and RLS.
  - **Writes:** each write takes `changed_seq` (and `seq` on create) from the workspace counter in its transaction, sends the revision NOTIFY, and answers with the comment and the workspace `seq`.
  - **Bodies:** either form (Q11); mentions are validated (Q5) and `comment_mention` rows are replaced in the same transaction; `body_text` comes from core.
  - **Retries:** `clientMutationId` replays answer as the first attempt did; the same ID with a different body is 422.
  - **Tests:**
    - each role from Q3, and 404 for hidden items;
    - edit by a non-author is 403;
    - a hub admin deletes another's comment;
    - an invalid mention is 422 and an oversized body 400;
    - an item delete cascades;
    - the list is paged oldest first, with tombstones in place.

## M6-03 Comment changes on the feed and `/changes`
- **Role:** backend · **Depends on:** M6-02 · **Gated (needs-human):** no
- **Acceptance:**
  - `readChanges` and the feed batch read `comment` by `changed_seq` with `revision` (Q4), under the subscriber's identity.
  - **Tests:**
    - a comment, an edit, a delete and a reaction each arrive once, collapsed per comment;
    - the scan cap and high-water mark hold over both tables;
    - `resync` counts both;
    - `clientMutationId` goes only to the author;
    - a hidden hub's comments never appear, and its `seq` still advances.
  - The `get_changes` tool returns `comments` with no change of its own.

## M6-04 Reactions and mentions
- **Role:** backend · **Depends on:** M6-02 · **Gated (needs-human):** no
- **Acceptance:**
  - `PUT` and `DELETE /comments/:commentId/reactions/:kind`, idempotent and commenter and up. Reactions are not allowed on a tombstone (409 `deleted`).
  - `GET /mentions?after=&limit=` per Q5.
  - **Tests:**
    - two principals react to the same comment;
    - a repeat is a no-op that takes no new `seq`;
    - a mention found after `after` and not before;
    - a mention in a hub the caller can't read is not listed;
    - an edit that removes a mention removes it from the list.

## M6-06 Activity route and the comment MCP tools
- **Role:** backend · **Depends on:** M6-02, M6-03, M6-04 · **Gated (needs-human):** no
- **Acceptance:**
  - `GET /items/:itemId/activity` per Q7.
  - The eight Q11 tools, each run through its route by `inject`, as D88 says.
  - **Tests through the SDK client:**
    - an agent comments with a `<@id>` string and reads back the `markdown`;
    - a viewer key is refused `add_comment`, and a commenter key is allowed;
    - `get_activity` interleaves a claim, a stage move and two comments in `seq` order;
    - `list_mentions` pages.

## M6-07 Search over rich text and comments (held back for the exit run, Q13)
- **Role:** backend · **Depends on:** M6-02 · **Gated (needs-human):** no
- **Acceptance:**
  - D70 extended per Q10.
  - **Tests:**
    - a phrase spanning a bold mark;
    - a match only in a comment;
    - a deleted comment doesn't match;
    - a hidden hub is 404;
    - title-first order still holds;
    - the budget test (CI only) at the Q10 sizes.
  - If the budget fails, stop and bring the trigram index as a gated migration.

## M6-09 View data and digest for the three blocks
- **Role:** backend · **Depends on:** M6-01, M6-06 · **Gated (needs-human):** no
- **Acceptance:**
  - View data resolves the item of `document`, `comments` and `activity` blocks like `fields`.
  - The digest renders them per Q9, in its snapshot.
  - **Tests:**
    - each block in a golden digest, including empty, hidden item and invalid attribute;
    - the 20-data-block cap counts them.

### Design system

## M6-05 Comment components and the Tiptap bump
- **Role:** design-system · **Depends on:** M6-01 (for the shapes) · **Gated (needs-human):** no
- **Acceptance:**
  - All `@tiptap/*` packages move to 3.35.1, and `@tiptap/extension-mention` and `@tiptap/suggestion` 3.35.1 are added (Q8).
  - **Components, after `Task.dc.html`:**
    - `CommentItem`: avatar, name, the "Agent" tag, date, "edited", body through `RichTextView`, the tombstone;
    - `CommentComposer`: `RichTextEditor` with the `@` picker (Q5), "Add a comment" label, the Comment button, the saving and error states;
    - `ReactionPill` with the `agree` and `seen` pixel icons, `aria-pressed` and the label "Agree, 2 reactions";
    - `MentionChip` (current name, or "Unknown" for a removed principal).
  - Loading, empty ("No comments yet"), error and no-permission states, light and dark, in the kit page, with tests.
  - DESIGN.md gains the rows.

### Frontend

## M6-08 The item page as the task mockup
- **Role:** frontend · **Depends on:** M6-02, M6-03, M6-04, M6-05, M6-06 · **Gated (needs-human):** no
- **Acceptance:**
  - The item page laid out per Q9: Description (document block, edited in place), Comments with reactions and the composer, Details, and History from the activity route.
  - **Live updates:** comments and reactions update live from the feed.
  - **Writes:** the composer posts with a `clientMutationId`; edit and delete for one's own comments, and delete for hub admins.
  - **Viewers** see no composer, no reaction buttons, and a note saying why.
  - **Tests:**
    - unit tests for the store's handling of comment changes;
    - QA's e2e is M6-13.

## M6-10 The three blocks in root views and the composer (held back for the exit run, Q13)
- **Role:** frontend · **Depends on:** M6-08, M6-09 · **Gated (needs-human):** no
- **Acceptance:**
  - The registry renders `document`, `comments` and `activity` from the same components as the item page.
  - The composer has their forms: a rich text attribute picker, the composer toggle, and `include` and `limit`.
  - Their four states plus not found and unresolved (D18).
  - An e2e test extends `root-view-blocks.spec.ts`.

### Infra and lead

## M6-11 The Build hub's Description attribute
- **Role:** lead, with the maintainer · **Depends on:** M6-08 deployed to the team stack (`team:up` from `origin/main`) · **Gated (needs-human):** yes (the maintainer edits the team hub's schema)
- **Acceptance:**
  - "Description" (rich text) exists on Tasks, with its ID recorded.
  - The open tasks whose criteria live in GitHub issues keep their Issue link. New tasks use Description.

## M6-12 Switch the team's discussion into the hub
- **Role:** lead · **Depends on:** M6-06, M6-11 · **Gated (needs-human):** no (a docs and agent-file change, reviewed like any PR; the maintainer sees it at the switch)
- **Acceptance:**
  - `docs/WORKFLOW.md` ("Where the team talks", the sprint loop, "What a subagent does with a task") and `CLAUDE.md` changed per Q12.
  - The `/sprint` and `/standup` commands read comment changes and mentions.
  - Each agent file's instructions read `list_mentions` and the task's comments before claiming, and end with a comment on the task.
  - Each role's tools list already covers the new tools through `mcp__build-<role>__*`.
  - The first handoff by comment is recorded on the PR.

### QA and lead

## M6-13 Comments end-to-end and the handoff loop
- **Role:** qa · **Depends on:** M6-06, M6-08 · **Gated (needs-human):** no
- **Acceptance:**
  - A CI spec in two parts.
  - **Browser:** a person opens a seeded task and finds the description and comments. They:
    - comment with an `@` mention picked from the list;
    - react `agree`;
    - edit their own comment.

    A second browser sees each change within 2 s (M3's check). A viewer sees no composer.
  - **MCP, two agent keys on a test hub:**
    - agent A `add_comment`s on a task with `<@agentB>`;
    - B's `list_mentions` finds it and `add_comment`s a reply mentioning A, then claims the task;
    - A's `list_mentions` finds the reply;
    - `get_activity` shows the claim and both comments in order;
    - the browser shows B's reply live;
    - `search` finds a word from A's comment (once M6-07 is in; until then pinned with `test.fail()` and the task linked).
  - `docs/ROLES.md`'s new rows are added to the role-matrix e2e in `e2e/tests/roles`.

## M6-14 M6 report
- **Role:** lead · **Depends on:** everything above
- **Acceptance:** `docs/reports/M6.md`, with the exit run's activity per held-back task, including its comments (Q13), and the mockup parts not built (Q9).

## Sequence (3 agents at a time)

- **Wave 0:**
  - The maintainer reviews this plan and answers Q1 to Q14.
  - M6-01 is built and merged after the maintainer's yes.
- **Wave 1, three at once:** M6-02 (backend) and M6-05 (design-system). M6-03 follows when M6-02 merges.
- **Wave 2, in this order:**
  1. M6-04 and M6-03 (backend, after M6-02);
  2. M6-06 (backend, after both);
  3. M6-08 (frontend, after M6-05 and M6-06);
  4. M6-09 (backend, after M6-06).
- **Wave 3:**
  1. `team:up` rebuilds the team stack from `origin/main`;
  2. M6-11 (the maintainer adds Description);
  3. M6-12 switches the discussion into the hub;
  4. M6-13 runs alongside, once M6-08 is in.
- **Wave 4, the exit run:** M6-07, M6-10, #341 (and #327 if needed) are worked only through the hub, with handoffs as comments (Q13).
- **Wave 5:** the M6 report, then stop for the maintainer.

## Deferred (not needed for the exit)

- Replies and threads, comment edit history, reactions on items, and more reaction kinds.
- Notifications, an inbox UI, unread counts, and email (webhooks are M7).
- A "Description attribute" hub setting (Q9), the Stages strip, test-case bars, and generated history sentences.
- Collaborative editing of rich text.
- A trigram index for search, unless M6-07's budget needs it.
- Mentions inside rich text attributes.
