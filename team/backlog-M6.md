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
- **The web app can't name agents.** `GET /members` lists only people who haven't been removed (`apps/api/src/members.ts`), so `usePrincipals.ts` shows an agent, or a removed member, as an avatar and a short ID, with no "Agent" tag (DESIGN, ActorChip). Agents get 403 on the list. Only hub admins may list a hub's agent keys (ROLES).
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

**Changes after review (#360):**
- **Names:** comment, activity and mention reads carry `{ id, name, kind }` for every author and mentioned principal. This is new Q14, gated with ROLES.
- **Gated batch:**
  - a reaction bumps the comment through one narrow `SECURITY DEFINER` function, so row-level security needn't let commenters update others' rows (Q6);
  - a `comment_guard` trigger keeps fixed columns fixed and tombstones final (Q2);
  - a mention added by an edit is stored at the edit's `seq`, so it reaches the inbox (Q5);
  - view data carries the entries of comments and activity blocks, and the digest renders those (Q9);
  - the new block configs include `binding` (Q9);
  - D88 is amended for the comment tools (Q11, Q15);
  - `clientMutationId` is echoed only on a comment's create (Q4);
  - the false claim about removed members' names is gone (Q3).
- **Optional points taken:**
  - search joins text nodes with `''` and accepts the false positives (Q10);
  - "reads what it would write" is narrowed to mentions (Q11);
  - the description is a hub setting, `description_attribute_id` beside D50's title (Q9);
  - the Build hub attribute's ID is whatever the UI gives (Q12);
  - M6-05 designs the control for a first reaction;
  - wave 1 is counted right;
  - the mention 422 is named (Q5).

**Changes after the second review (#360):**
- **Reactions:** `touch_comment` becomes `set_reaction(p_comment_id, p_kind, p_on)`, one `SECURITY DEFINER` function that writes the caller's reaction and bumps the comment together. It is scoped to `rls_workspace()`, which closes a cross-workspace hole, and the app gets no write grant on `comment_reaction` (Q6).
- **Mentions:** they are written only on the author's own comment (Q3).
- **Deletes:** a deleted comment's mentions and reactions are cleared through a `DELETE` policy limited to deleted comments (Q3).
- **Names:** the item read also names the item's actor values, and ROLES covers agents seeing people's names (Q14).
- **M6-02:** follows Q5's edit rule.
- **Templates:** carry `descriptionAttributeId`, and D71 is amended (Q9, Q15).
- **View data:** comments and activity entries count toward D83's 1,000 (Q9).
- **`comment_guard`:** also checks `deleted_by` and that `changed_seq` only rises (Q2).

**Already decided for M6:**
- **Maintainer, 2026-12-02:** go for M6, planned first, with its contracts and migration brought as one gated batch (the M5 report's question 3).
- **Maintainer, 2026-12-02, the rest of the M5 report:** the parts built without a mockup (template export and import, the freshness UI) are fine as they are; the sprint-6 follow-ups (BLD-31, BLD-33, BLD-34, BLD-36, BLD-27 = #340, BLD-30 = #349, and BLD-37 found since) finish first and are in progress; the stray `.pnpm-store/` and the old worktrees are removed. Any follow-up not merged when wave 1 starts joins wave 1.

## Decisions (were open questions)

**Decided by the maintainer on 2026-12-02, all as proposed** (PR #360), including the two named choices: deleting an item deletes its comments (Q2, cascade), and the item page's description is a hub setting, `description_attribute_id` (Q9). They are recorded as D93 onward in M6-01's PR (Q15). Each **Decide** below was a choice the plan couldn't make alone.

**Q1. Where comments live (D9, D58).** **Decide:** comments get their own table, not revisions, and share the workspace's revision counter.
- **Why not revisions:** a revision takes the item's next `version` (`UNIQUE (workspace_id, item_id, version)`). A comment written as a revision would bump the version, so every comment would turn someone's open edit, or an agent's `patch_item`, into a 409. Comments are not item values (PRODUCT: "Comments hang on items").
- **Migration 0020, table `comment`:**
  - `(workspace_id, id, hub_id, item_id, seq, changed_seq, author, body jsonb, body_text text, created_at, edited_at, deleted_at, deleted_by, deleted_cause, client_mutation_id)`, with the primary key `(workspace_id, id)`.
  - Foreign keys to `item` (`ON DELETE CASCADE`, see Q2) and `principal`.
  - Indexes `(workspace_id, item_id, seq)` and `(workspace_id, changed_seq)`.
  - `client_mutation_id` is unique per workspace and author, as on `revision` (D59).
- **One counter:** `seq` is taken from `workspace.next_revision_seq` when the comment is created and never changes. It is the comment's place among the item's changes (Q7). `changed_seq` takes a new number on every edit, delete or reaction (Q6), and it is what the feed reads (Q4).
  - So clients and agents keep one `after`, and D58's high-water rule holds unchanged: nothing below the counter can appear later.
  - The cost: `workspace_guard` must let commenters (`rls_hubs(2)`) take the number. That is an RLS change, so it is gated. Comment writes also queue on the workspace row with item writes, which is fine at D75's tens of writes a minute.
- **Flat, no replies.** The mockup is flat, and a handoff needs a mention (Q5), not a thread. ARCHITECTURE's `parent_id` is dropped. One level of replies can be added later without a data change to existing rows.
- **Body:** the rich text node set plus a `mention` node (Q5), at most 16 KiB of JSON and 10 levels of nesting, and not empty. `body_text` is the plain text, written by the API from core's `richTextPlainText`, for search (Q10).
- **Creating one:** `clientMutationId` is accepted on create only, for safe retries (D59), since an agent's retry after a dropped connection must not post twice.
  - The row has one column for it, so edits, deletes and reactions take none. Reactions are idempotent, and an edit is last write wins by its author.
  - No comment write takes a `cause`, since a comment is itself the "why". The exception is `delete_comment`, whose optional `cause.note` is stored on the tombstone (`deleted_cause`) as a moderation reason.
  - This amends D88's "every write takes `clientMutationId` and `cause`" (Q15).

**Q2. Editing and deleting (D9, D52).** **Decide:**
- **Edit:** only the author edits, at any time. The comment shows "edited" with `edited_at`. No edit history is kept: the comment table is not the append-only log, and D9 stays about items. *Not sure:* if you want edits on the record, the alternative is a small `comment_edit` log, which is more migration for little use at D75's sizes.
- **Delete:** the author, or a hub admin (moderation), may delete. The row stays as a tombstone: `body` and `body_text` are cleared, `deleted_at` and `deleted_by` are set, and its mentions and reactions are deleted. The list shows "Comment deleted" in its place, so the conversation still reads in order. Agents are never hub admins (D28), so an agent deletes only its own comments.
- **`comment_guard`**, a `BEFORE UPDATE` trigger in 0020 like `revision_guard` (it skips roles RLS doesn't apply to):
  - `seq`, `author`, `item_id`, `hub_id`, `created_at` and `client_mutation_id` never change;
  - a tombstone is final: once `deleted_at` is set, nothing changes;
  - on a row that isn't the caller's, the only allowed update is to a tombstone (a hub admin's delete), never a new body;
  - a delete sets `deleted_by = rls_principal()`;
  - `changed_seq` only goes up.

  Column grants can't do this, since they apply to everyone.
- **Deleting the item** deletes its comments, by cascade. A deleted item's history is already unreadable (M3), so its comments would be too. This is deleting data, so it is named here for your yes. The alternative is to keep them unreadable, as revisions are.

**Q3. Who may do what (ROLES.md, D26, gated).** **Decide:** amend the hub actions table:

| Action | hub admin | editor | commenter | viewer |
|---|---|---|---|---|
| Read comments, reactions and activity | ✓ | ✓ | ✓ | ✓ |
| Comment, and react to comments | ✓ | ✓ | ✓ | — |
| Edit or delete one's own comment | ✓ | ✓ | ✓ | — |
| Delete anyone's comment | ✓ | — | — | — |

- **Core:** gains `comment.react`, `comment.editOwn` and `comment.delete` (own, or any for a hub admin) beside `comment.create`.
- **RLS on `comment`:**
  - reading needs `rls_hubs(1)` on the comment's `hub_id`;
  - inserting needs `rls_hubs(2)`, `author = rls_principal()`, and the item in that hub;
  - updating your own needs `rls_hubs(2)`; updating anyone's needs `rls_hubs(4)`, and `comment_guard` (Q2) limits that to a delete;
  - there is no `DELETE` grant, since deletes are tombstones.
- **RLS on `comment_mention`:**
  - reading follows the comment's hub, as above;
  - inserting and deleting need the comment to be the caller's own (`author = rls_principal()`) and not deleted, the way `revision_insert` requires `actor = rls_principal()`. So nobody can put a mention in someone else's comment, or in an inbox through it.
- **RLS on `comment_reaction`:**
  - reading follows the comment's hub, as above;
  - the app role has no `INSERT` or `DELETE` grant: reactions are written only by `set_reaction` (Q6), always as `rls_principal()`.
- **Clearing a deleted comment:** one `DELETE` policy on each link table allows deleting rows whose comment is deleted, at `rls_hubs(2)` on its hub. Only the author or a hub admin can delete a comment (`comment_guard`), and a deleted comment is final, so this clears nothing anyone could still use. The API does it in the same transaction as the delete.
- **A lost grant:** a principal who lost their grant keeps their comments, as their revisions stay. A removed member's principal row stays (0007), so their comments keep their author. Today's web app shows a removed member as a short ID; with Q14 it shows their name.

**Q4. Comments on the feed and `/changes` (D57, D58).** **Decide:** a comment change is a second kind of change in the same messages.
- **Contract:** `feed.ts` gains `commentChangeSchema` `{ seq, hubId, itemId, commentId, comment: Comment | null }`, as the comment is now, collapsed per comment like items. `changesMessageSchema` and the `/changes` response gain `comments: CommentChange[]` beside `changes`.
- **Reading:** `readChanges` reads `comment` rows by `changed_seq` in the same range it examines in `revision`, under the same row-level security, so the scan cap, the high-water mark and `resync` past 1,000 count both kinds together.
- **Who sees what:** `clientMutationId` goes back only to the author, as on items, and only on the change where `changed_seq = seq` (the create). Otherwise an edit or a reaction would echo an ID that belongs to an earlier write. A reaction is a comment change (its counts changed), so a reader's open page updates live.
- **Comment shape** (`packages/core/src/comment.ts`): `{ id, itemId, hubId, seq, author, body | null, markdown | null, createdAt, editedAt?, deletedAt?, deletedBy?, reactions }`.
  - `markdown` is `richTextToMarkdown` of the body, with mentions written `<@principal-id>`, so an agent reads a comment without walking ProseMirror JSON.
  - `reactions` is `[{ kind, by: principalId[] }]`; see Q6.
  - `principals` is `{ id, name, kind }` for the author, the deleter, every mentioned principal and every reactor (Q14).

**Q5. Mentions.** **Decide:** a mention is a node in a comment body, findable by query, with no notification system.
- **The node:** `{ type: "mention", attrs: { id } }`, inline, allowed in comment bodies only, not in rich text attributes. That keeps the M1 type contract unchanged. The label is never stored: the reader's app shows the principal's current name.
- **Who can be mentioned:** any active principal of the workspace, person or agent, checked the way an actor value is checked (ARCHITECTURE, type contract). Unknown and removed IDs are the same 422 `invalid_mention`. At most 20 mentions per comment.
  - Accepted: the 422 lets a commenter, an agent included, test whether a principal ID exists in the workspace. Actor values already allow the same to editors, and IDs aren't secrets.
  - Mentioning someone without a grant on the hub is allowed and does nothing: they can't read it.
  - Checking "holds a grant here" would let a commenter list who holds grants, which ROLES keeps for hub admins.
- **Storage:** `comment_mention (workspace_id, principal_id, seq, comment_id, hub_id)`, primary key in that order, so "mentions of me after `seq`" is one index range. It is written with the comment at the comment's `seq`. On an edit:
  - unchanged mentions keep their rows;
  - new ones are inserted at the edit's `changed_seq`;
  - removed ones are deleted.

  So a mention added by an edit lands above the reader's `after`, and an old one never comes back as new.
- **Reading:** `GET /v1/workspaces/:w/mentions?after=&limit=` lists the caller's own mentions, oldest first, as comments with their `itemId`, under row-level security, with a high-water `seq` like `/changes`. It is the agent's inbox (the `list_mentions` tool, Q11).
- **Not in M6:**
  - no notifications, email, unread counts or inbox UI;
  - a person sees a mention when they open the item, and the mention is shown in `--ink` with the link border (DESIGN, links);
  - PRODUCT doesn't ask for notifications, and webhooks (D23) are M7.
- **The composer's picker** offers:
  - the workspace's people (the member list every person already reads);
  - agents already on this item: authors and mentions in its comments, with names from Q14, and values of its actor attributes;
  - the agent's typed ID, which works anyway.

  ROLES keeps the list of a hub's agent keys for hub admins, so the picker cannot list every agent of the hub. *Not sure this is enough for people;* a "mentionable agents" read would be a further ROLES change.

**Q6. Reactions.** **Decide:** a closed set of the mockup's two, on comments only.
- **Kinds:** `agree` (the tick) and `seen` (the eyes), as pixel icons in the design system. A third kind is a core change later.
- **Storage:** `comment_reaction (workspace_id, comment_id, kind, principal_id, at)`, with the primary key in that order: one of each kind per principal per comment. Adding or removing one is idempotent and shows on the feed (Q4).
- **The write:** `set_reaction(p_comment_id, p_kind, p_on)` is a narrow `SECURITY DEFINER` function, `SET search_path = public, pg_temp`, like D52's delete. It does the reaction write and the bump together:
  1. It locks the workspace row (`rls_workspace()`), then the comment found by `workspace_id = rls_workspace() AND id = p_comment_id`, the same lock order as every comment write. Comment and hub IDs repeat across workspaces, so the comment is never looked up by ID alone.
  2. It checks that the caller has `rls_hubs(2)` on the comment's hub and that the comment isn't deleted. A missing or hidden comment is "not found", alike.
  3. It inserts or deletes only the caller's own row (`principal_id = rls_principal()`).
  4. Only when that changed something does it take `next_revision_seq` from `rls_workspace()` and set the comment's `changed_seq`.
- **What that gives:**
  - a commenter reacts to others' comments without any `UPDATE` right on them;
  - nobody can react as someone else;
  - nobody can bump a comment without reacting.
- **Not chosen:** reading reactions by their own `seq` would avoid the function, but it would make `/changes` read a third table.
- **The first reaction:** the mockup shows only pills that already have a count. M6-05 designs a quiet "React" control that offers both kinds.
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
- **Registry:** `BLOCK_TYPES` gains:
  - `document`, config `{ binding, attribute }`, where `attribute` is a rich text attribute;
  - `comments`, config `{ binding, composer: boolean, limit }`;
  - `activity`, config `{ binding, include, limit }`.

  `binding` is `itemBindingSchema`, as in `fields`, and `limit` is 5 to 50. All three are data blocks with `bindings: ['item']`, like `fields`, so a root view can show them for a fixed, rule-picked or `$block`-selected item. They count against D77's 20 data blocks.
- **View data** (D83) resolves their item as it does for `fields`. In the same snapshot, it also carries the newest `limit` comments of a `comments` block and the newest `limit` entries of an `activity` block.
  - These comments and entries count toward D83's 1,000 items per view data answer, with items. One page can't go past 1,000 things whatever mix of blocks it has.
  - They stay under D83's one request, deadline and in-flight count.
  - The blocks refetch with view data on the feed. "Show more" on the page pages through the comments and activity routes.
- **The digest** (D86) renders that view data, so the two can't disagree:
  - `document` as the attribute's Markdown, cut to 2 KiB;
  - `comments` as one line per comment, `- <name>, <date>: <markdown, one line>`;
  - `activity` as one line per entry.
- **The item page** stays a fixed page (no per-folder item template), laid out like the mockup:
  - title;
  - the description, from the hub's description attribute (below), shown as a document block with the heading "Description" and edited in place, instead of as a field;
  - Comments with reactions and the composer;
  - Details;
  - activity as the right-hand "History", with `include` on revisions, since comments are already shown.

  These are the same components the blocks use.
- **The description attribute:** a hub setting, `description_attribute_id` on the hub's folder row, next to D50's `title_attribute_id` and built the same way. D71's template carries it as `descriptionAttributeId` beside `titleAttributeId`, so export and import keep it.
  - It is one of the hub's `rich_text` attributes, set in hub settings by hub admins, and cleared when the attribute is removed.
  - Without one, the item page shows rich text attributes as fields, as today.
  - It costs one column in 0020, and avoids reviving the "first by position" stopgap that D50 retired.
  - The alternative, "the first rich text attribute by position", needs no column. Either is fine; this one is your choice.
- **Not built, as in D82:**
  - the Stages strip, which needs per-stage dates the model doesn't hold; the Stage select shows in Details;
  - the QA pass/fail bar, which needs a test-case type;
  - the generated history sentences (Q7);
  - "Open test plan".

  The Pull request and QA groups are ordinary attributes in Details.

**Q10. Search over rich text and comments (D70).** **Decide:** extend D70's route, with no new shape and no index.
- **Rich text:** every `rich_text` attribute of the hub is matched by `ILIKE` on its text nodes joined in order (`jsonb_path_query(value, 'strict $.**.text')`, joined with `''`), so a phrase across bold and plain text still matches. Accepted: the join can't see block boundaries, so the end of one paragraph runs into the start of the next and can give a false match.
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
  - The comment's `markdown` (Q4) writes mentions back as `<@id>`, so an agent reads a mention as it would write one. Other text is not round-tripped: `markdown` escapes Markdown characters, which a string body takes literally.
  - The HTTP route takes the same two forms, so the tool still mirrors the route.
- **`clientMutationId` and `cause`:** only `add_comment` takes `clientMutationId`, and only `delete_comment` takes `cause` (Q1). D88 is amended to say so.
- **Contract:** the tool names, inputs and annotations join `packages/core/src/mcp.ts` (D88):
  - read-only: `list_comments`, `get_activity`, `list_mentions`;
  - destructive: `delete_comment`;
  - idempotent: `react`, `unreact`.

**Q12. What moves from GitHub into the hub (D90).** **Decide:** amend D90. Discussion moves into comments on tasks; the diff and its verdicts stay on GitHub.
- **Moves into the hub:**
  - **The task's description and acceptance criteria:** a new `rich_text` attribute "Description" on the Build hub, set as its description attribute (Q9). The lead writes it on create. No more GitHub issues just for long criteria (#348's rule ends).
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
- **The Build hub's new attribute:** it can't be added by the seed to an existing hub (#344's rule) or by an agent (D78). The maintainer adds "Description" (rich text) in hub settings and sets it as the hub's description attribute, or the lead asks for a one-off `pnpm team:seed --add-description`. **Decide:** the maintainer adds it by hand, which is one form and no new script. The UI picks the ID, so WORKFLOW records whatever ID it gets.

**Q13. The exit run (D92's pattern).** **Decide:** a real sprint after the switch (M6-12), held back the way M5 held work back.
- **Held back:** M6-07 (search, backend), M6-10 (blocks in root views and the composer, frontend), and #341 (grouping by a date with time in the reader's time zone, frontend). Plus, if design-system has none left by then, #327 (DataTable tidy-ups).
- **How it runs:** they are worked only through the hub, with these handoffs as comments with mentions:
  - the reviewer's "changes requested" summary to the author;
  - QA's failure to the author;
  - at least one question from frontend to backend about a contract;
  - the lead's dispatch notes.
- **The record:** the M6 report shows each held-back task's activity (`get_activity`): writes, causes and comments in one list.
- **CI:** QA's e2e (M6-13) checks the same handoff against a test hub.

**Q14. Naming authors, and agents in the UI (ROLES, gated).** **Decide:** comment, activity and mention responses carry `principals: { id, name, kind }[]` for every principal they name: authors, deleters, mentions, reactors and revision actors. The list covers only principals in entries the reader can already see.
- **Why:** today the web app names only people who haven't been removed. The mockup's "qa-agent · Agent", and every agent comment in the exit, would show as a short ID with no tag.
- **What it reveals:** a principal's name and kind, only where that principal already acted or was named on an item the reader can read. Listing a hub's agents stays with hub admins.
- **Actor values:** the single-item read (`GET /items/:itemId`, which the item page uses) gains the same `principals` for the item's actor values and `updatedBy`. So Details ("Reviewers: Kofi, review-agent"), the Build hub's Owner and Reviewer, and the picker's actor values are named too. Tables, lists and boards in root views still name people only from `/members`, as today (Deferred).
- **ROLES change:** both directions are written down.
  - The "Agent keys" section says a key's name and kind are shown to readers of items it acted on, commented on, was mentioned in or is an actor value of.
  - The same section says an agent key sees the names and kinds of people who did so in its hub, though never the member list.
- **Not chosen:** a lookup by IDs limited to principals that appear in the hub. It needs its own route, and RLS to answer "appears in the hub".
- **History:** the web app uses these names in History and on the item page's ActorChips too, so a removed member or an agent shows a name there as well.

**Q15. Recording the answers.** Q1 to Q14 are recorded in `docs/DECISIONS.md` as D93 onward in the gated PR (M6-01). D15 and D77 are amended (three blocks built), as are D44 and ARCHITECTURE (no `document` table; mention node in comments only), D50 (the description attribute beside the title), D70 (rich text and comments), D71 (`descriptionAttributeId` in the template), D86 (the digest of the new blocks), D88 (which comment tools take `clientMutationId` and `cause`) and D90 (what moved). `docs/ROLES.md` gains the rows in Q3 and the line in Q14.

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
    - the `principals` reference shape (Q14) on comment, activity and mention responses;
    - `description_attribute_id` on the hub shapes and the hub settings update, and `descriptionAttributeId` in `hub-template.ts` (Q9);
    - `principals` on the single-item read (Q14);
    - `views.ts`: `document`, `comments` and `activity` in `BLOCK_TYPES` with their configs and a check that `document.attribute` is rich text;
    - `mcp.ts`: the Q11 tools;
    - `view-data.ts`: the entries of comments and activity blocks (Q9); `digest.ts` notes their rendering.
  - **Migration `0020_comments`:**
    - `comment`, `comment_mention` and `comment_reaction` as in Q1, Q5 and Q6, every key and index leading with `workspace_id`;
    - checks on body size, a tombstone with a null body, and `deleted_by` only with `deleted_at`;
    - RLS per Q3, and grants to `sixteenbit_app`: `SELECT`, `INSERT` and `UPDATE` on chosen columns of `comment`, `SELECT`, `INSERT` and `DELETE` on `comment_mention`, and `SELECT` and `DELETE` on `comment_reaction` (Q3);
    - `workspace_guard` amended so `rls_hubs(2)` may take `next_revision_seq`;
    - `comment_guard` (Q2) and `set_reaction` (Q6);
    - `folder.description_attribute_id` on hub rows, guarded like `title_attribute_id` (Q9);
    - the down migration drops all of it and restores the guard.
  - **Tests:**
    - migration up and down on a throwaway database;
    - RLS for each of the four hub roles, an agent and a viewer-capped person;
    - a commenter takes a `seq`, and a viewer can't;
    - a comment on an item in a hidden hub is invisible and can't be inserted;
    - `comment_guard`: an author can't change `seq`, `author`, `item_id`, `hub_id` or `created_at`, or undo a tombstone; a hub admin can tombstone another's comment but not rewrite its body; `deleted_by` must be the caller; `changed_seq` can't go down;
    - `set_reaction`:
      - a commenter reacts to another's comment, and a viewer can't;
      - a deleted comment can't be reacted to;
      - a repeat changes nothing and takes no `seq`;
      - two workspaces with the same hub ID and the same comment ID: a call from one never reads, reacts to or bumps the other, and never takes the other's counter;
    - link tables:
      - a direct insert into `comment_reaction` is refused;
      - a mention can't be inserted or deleted on someone else's comment;
      - a deleted comment's mentions and reactions can be cleared, and a live comment's can't, except the author's own mentions.
  - **Docs:**
    - ARCHITECTURE: data model, API rows (comments, reactions, mentions, activity), the `document` row removed, the feed shape;
    - `docs/ROLES.md`: Q3 and Q14;
    - DECISIONS: D93 onward, with the amendments in Q15.

### Backend

## M6-02 Comments API
- **Role:** backend · **Depends on:** M6-01 · **Gated (needs-human):** no
- **Acceptance:**
  - **Routes:** `GET` and `POST /items/:itemId/comments`, `PATCH /comments/:commentId` (author only), `DELETE /comments/:commentId` (author or hub admin, a tombstone), each through `can()` and RLS.
  - **Writes:** each write takes `changed_seq` (and `seq` on create) from the workspace counter in its transaction, sends the revision NOTIFY, and answers with the comment and the workspace `seq`.
  - **Bodies:** either form (Q11); mentions are validated (Q5) and written by Q5's edit rule (unchanged ones kept, new ones at the edit's `changed_seq`, removed ones deleted) in the same transaction; a delete clears the comment's mentions and reactions (Q3); `body_text` comes from core.
  - **Retries:** a create's `clientMutationId` replays answer as the first attempt did; the same ID with a different body is 422.
  - **Names:** responses carry `principals` (Q14). A test checks that an agent author and a removed member are named, and that no principal outside the page's entries is listed.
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
    - `clientMutationId` goes only to the author, and only on the create, never after an edit or a reaction;
    - a hidden hub's comments never appear, and its `seq` still advances.
  - The `get_changes` tool returns `comments` with no change of its own.

## M6-04 Reactions and mentions
- **Role:** backend · **Depends on:** M6-02 · **Gated (needs-human):** no
- **Acceptance:**
  - `PUT` and `DELETE /comments/:commentId/reactions/:kind`, idempotent and commenter and up, through `set_reaction` (Q6). Reactions are not allowed on a tombstone (409 `deleted`).
  - `GET /mentions?after=&limit=` per Q5.
  - **Tests:**
    - two principals react to the same comment;
    - a repeat is a no-op that takes no new `seq`;
    - a mention found after `after` and not before;
    - a mention in a hub the caller can't read is not listed;
    - an edit that removes a mention removes it from the list;
    - an edit that adds a mention is listed after the reader's `after`, and the unchanged mentions don't come back.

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
  - View data resolves the item of `document`, `comments` and `activity` blocks like `fields`, and carries the comments and activity entries (Q9).
  - The digest renders them from view data.
  - **Tests:**
    - each block in a golden digest, including empty, hidden item and invalid attribute;
    - the 20-data-block cap counts them;
    - a page with 20 activity blocks stays inside D83's deadline.

### Design system

## M6-05 Comment components and the Tiptap bump
- **Role:** design-system · **Depends on:** M6-01 (for the shapes) · **Gated (needs-human):** no
- **Acceptance:**
  - All `@tiptap/*` packages move to 3.35.1, and `@tiptap/extension-mention` and `@tiptap/suggestion` 3.35.1 are added (Q8).
  - **Components, after `Task.dc.html`:**
    - `CommentItem`: avatar, name, the "Agent" tag, date, "edited", body through `RichTextView`, the tombstone;
    - `CommentComposer`: `RichTextEditor` with the `@` picker (Q5), "Add a comment" label, the Comment button, the saving and error states;
    - `ReactionPill` with the `agree` and `seen` pixel icons, `aria-pressed` and the label "Agree, 2 reactions";
    - a quiet "React" control that adds the first reaction of either kind (Q6);
    - `MentionChip`, with the name and kind from Q14, or the short ID when a principal isn't named.
  - Loading, empty ("No comments yet"), error and no-permission states, light and dark, in the kit page, with tests.
  - DESIGN.md gains the rows.

### Frontend

## M6-08 The item page as the task mockup
- **Role:** frontend · **Depends on:** M6-02, M6-03, M6-04, M6-05, M6-06 · **Gated (needs-human):** no
- **Acceptance:**
  - Hub settings gain "Description attribute" beside the title attribute (Q9).
  - Agents and removed members are named, with the "Agent" tag, from `principals` (Q14).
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
  - "Description" (rich text) exists on Tasks and is the hub's description attribute, with its ID recorded in WORKFLOW.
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
  - The maintainer reviews this plan and answers Q1 to Q15.
  - M6-01 is built and merged after the maintainer's yes.
- **Wave 1:** M6-02 (backend) and M6-05 (design-system), with any sprint-6 follow-up still open as the third. M6-03 follows when M6-02 merges.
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
- The Stages strip, test-case bars, and generated history sentences.
- Collaborative editing of rich text.
- A trigram index for search, unless M6-07's budget needs it.
- Mentions inside rich text attributes.
- Naming agents and removed members in tables, lists and boards (Q14 covers the item page only).
