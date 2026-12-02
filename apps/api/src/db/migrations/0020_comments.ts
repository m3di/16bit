import { sql, type Kysely } from 'kysely'

// M6 (M6-01, D93 to D101, D106): comments, mentions, reactions, the hub's description attribute,
// and the names a reader may see.
//
// - `comment` (D93): flat, on one item, in the item's hub. `seq` is taken from the workspace's
//   revision counter when it is created and never changes: its place among the item's changes.
//   `changed_seq` takes a new number on every change (edit, delete, reaction) and is what the
//   feed reads (D96), so clients keep one `after` (D58). A composite foreign key
//   `(workspace_id, hub_id, item_id)` to `item` holds the comment to its item's hub and deletes
//   it with the item (D94). `body` is a comment body document (`commentBodyDocSchema` in core);
//   `body_text` its plain text for search (D102). `client_mutation_id` is unique per workspace
//   and author where set, as on `revision` (D59). A tombstone (D94) has no body, and records who
//   deleted it, when, and an optional reason (`deleted_cause`, a cause's shape, D63).
// - `comment_mention` (D97): one row per principal a comment mentions, keyed
//   `(workspace_id, principal_id, seq, comment_id)` so "mentions of me after `seq`" is one index
//   range. `seq` is the change that added it: the comment's create, or the edit that added it.
//   Its `hub_id` is its comment's, by a composite foreign key to `comment (workspace_id, hub_id,
//   id)`, so reads that check it against the caller's hubs are as strict as reading the comment
//   (the reviewer's note 1 on #360).
// - `comment_reaction` (D98): one row per comment, kind and principal. Kinds are `agree` and
//   `seen` (`REACTION_KINDS`), by a CHECK.
// - Row-level security (D95, docs/ROLES.md). Reads need any grant on the hub. A comment is
//   inserted by a commenter or above as its author, fresh (not edited, not deleted, `changed_seq
//   = seq`). Its author updates it at commenter or above; a hub admin updates anyone's, which
//   `comment_guard` limits to a tombstone. No DELETE grant: a delete is a tombstone, and the
//   item's delete cascades as the owner. Mentions are written only on the caller's own live
//   comment, at the comment's current `changed_seq`. Reactions have no INSERT or DELETE grant:
//   `set_reaction` writes them. Both link tables allow clearing the rows of a deleted comment
//   (a tombstone is final, so this takes nothing anyone can still use).
// - `comment_guard` (D94), BEFORE UPDATE, skipping roles RLS does not apply to, like the guards
//   in 0008: the fixed columns never change, a tombstone is final, an update to someone else's
//   comment can only make it a tombstone, a delete names the caller as `deleted_by`, and every
//   update takes a higher `changed_seq`.
// - `set_reaction(comment, kind, on)` (D98), SECURITY DEFINER: the caller's own reaction and the
//   comment's bump, together. It refuses a kind outside `REACTION_KINDS` itself (22023), with
//   the CHECK as the backstop (the reviewer's note 2 on #360); the API decides `comment.react`
//   with `can()` first, so a viewer gets its 403 before the call.
// - `workspace_guard` and `workspace_update` (D95): a commenter (`rls_hubs(2)`) may take
//   `next_revision_seq`, which comment writes share with item writes. Down restores both.
// - `principal_refs(ids)` (D106), SECURITY DEFINER: the names and kinds of principals of the
//   caller's workspace. Agents can't read `principal` (only themselves), so this is how a
//   response names the people and agents in what it returns. The API passes only IDs from the
//   entries it is returning, read under the caller's row-level security; the function itself
//   answers for any ID of the workspace, to any active member. That is the decision in D106
//   ("not chosen: a lookup limited to principals that appear in the hub"), and IDs are no
//   secret (D97). At most 1,000 IDs a call.
// - `folder.description_attribute_id` (D101), built like `title_attribute_id` (0009): hub rows
//   only (a CHECK), an attribute of the same hub (composite foreign key), of type `rich_text`
//   (`folder_description_check`; an attribute named as one can't change type either), cleared
//   when the attribute is deleted (ON DELETE SET NULL on that column alone), a partial index for
//   that lookup, in the folder UPDATE grant and in `folder_guard`'s column list. folder_guard is
//   replaced here; 0016 stays as merged and `down` restores its body.
//
// Lock order for comment writes (M6-02, M6-04), so they never deadlock with item writes:
//
//   1. the caller's own grant on the hub FOR SHARE, as item writes take it;
//   2. the comment's item FOR KEY SHARE (an insert's foreign key takes it too). An item delete
//      takes the item row first and then, through the cascade, the item's comments, before the
//      workspace row; a comment write that took the workspace row before the item could close
//      a cycle with it;
//   3. the workspace row (`next_revision_seq`);
//   4. the comment row, then its mentions and reactions.
//
// Errors `set_reaction` raises, for the API to map:
//   16B09  comment missing, or in a hub the caller can't read   -> 404
//   16B10  comment deleted                                      -> 409 deleted
//   22023  a kind outside REACTION_KINDS                        -> 400
//   42501  caller below commenter on the comment's hub           -> 403

/** The body cap as stored: Postgres prints jsonb with a space after each `:` and `,`. */
const BODY_PRINTED_MAX = 2 * 16 * 1024

/** workspace_guard with commenters allowed to take next_revision_seq. */
const WORKSPACE_GUARD_0020 = sql`
  CREATE OR REPLACE FUNCTION workspace_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = public, pg_temp
  AS $$
  BEGIN
    IF NOT row_security_active('workspace') THEN RETURN NEW; END IF;
    -- Item writes (editor and up) and comment writes (commenter and up, D95) share the counter.
    IF NEW.next_revision_seq IS DISTINCT FROM OLD.next_revision_seq
       AND (NEW.next_revision_seq <> OLD.next_revision_seq + 1
            OR cardinality(rls_hubs(2)) = 0) THEN
      RAISE EXCEPTION 'next_revision_seq is taken by item and comment writes only'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.next_access_seq IS DISTINCT FROM OLD.next_access_seq
       AND (NEW.next_access_seq <> OLD.next_access_seq + 1
            OR NOT (rls_admin() OR cardinality(rls_hubs(4)) > 0)) THEN
      RAISE EXCEPTION 'next_access_seq is taken by access changes only' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END
  $$;
`

/**
 * workspace_guard exactly as 0008 created it, whitespace included, so the function after `down`
 * is the one 0008 left (`pg_get_functiondef` compares equal; comments-schema.test.ts).
 */
const WORKSPACE_GUARD_0008 = sql`
    CREATE OR REPLACE FUNCTION workspace_guard() RETURNS trigger
    LANGUAGE plpgsql SET search_path = public, pg_temp
    AS $$
    BEGIN
      IF NOT row_security_active('workspace') THEN RETURN NEW; END IF;
      IF NEW.next_revision_seq IS DISTINCT FROM OLD.next_revision_seq
         AND (NEW.next_revision_seq <> OLD.next_revision_seq + 1
              OR cardinality(rls_hubs(3)) = 0) THEN
        RAISE EXCEPTION 'next_revision_seq is taken by item writes only' USING ERRCODE = '42501';
      END IF;
      IF NEW.next_access_seq IS DISTINCT FROM OLD.next_access_seq
         AND (NEW.next_access_seq <> OLD.next_access_seq + 1
              OR NOT (rls_admin() OR cardinality(rls_hubs(4)) > 0)) THEN
        RAISE EXCEPTION 'next_access_seq is taken by access changes only' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END
    $$;
`

/** folder_guard with `description_attribute_id` in its column list. */
const FOLDER_GUARD_0020 = sql`
  CREATE OR REPLACE FUNCTION folder_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = public, pg_temp
  AS $$
  BEGIN
    IF NOT row_security_active('folder') THEN RETURN NEW; END IF;
    IF (NEW.name, NEW.color, NEW.parent_id, NEW.title_attribute_id,
        NEW.description_attribute_id, NEW.opens_on_folder_id, NEW.version)
         IS DISTINCT FROM
       (OLD.name, OLD.color, OLD.parent_id, OLD.title_attribute_id,
        OLD.description_attribute_id, OLD.opens_on_folder_id, OLD.version)
       AND NOT OLD.hub_id = ANY (rls_hubs(4)) THEN
      RAISE EXCEPTION 'only a hub admin changes a folder' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END
  $$;
`

/** folder_guard exactly as 0016 created it, whitespace included. */
const FOLDER_GUARD_0016 = sql`
  CREATE OR REPLACE FUNCTION folder_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = public, pg_temp
  AS $$
  BEGIN
    IF NOT row_security_active('folder') THEN RETURN NEW; END IF;
    IF (NEW.name, NEW.color, NEW.parent_id, NEW.title_attribute_id, NEW.opens_on_folder_id,
        NEW.version)
         IS DISTINCT FROM
       (OLD.name, OLD.color, OLD.parent_id, OLD.title_attribute_id, OLD.opens_on_folder_id,
        OLD.version)
       AND NOT OLD.hub_id = ANY (rls_hubs(4)) THEN
      RAISE EXCEPTION 'only a hub admin changes a folder' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END
  $$;
`

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE comment (
      workspace_id        text        NOT NULL REFERENCES workspace (id),
      id                  text        NOT NULL,
      hub_id              text        NOT NULL,
      item_id             text        NOT NULL,
      seq                 bigint      NOT NULL CHECK (seq >= 1),
      changed_seq         bigint      NOT NULL,
      author              text        NOT NULL,
      body                jsonb,
      body_text           text,
      created_at          timestamptz NOT NULL DEFAULT now(),
      edited_at           timestamptz,
      deleted_at          timestamptz,
      deleted_by          text,
      deleted_cause       jsonb,
      client_mutation_id  uuid,
      PRIMARY KEY (workspace_id, id),
      CONSTRAINT comment_hub_key UNIQUE (workspace_id, hub_id, id),
      -- Every change takes its own number from the workspace counter (D96).
      CONSTRAINT comment_changed_seq_key UNIQUE (workspace_id, changed_seq),
      CONSTRAINT comment_changed_seq_check CHECK (changed_seq >= seq),
      -- A live comment has a body object within the cap (core's is the real one, 16 KiB of
      -- compact JSON); a tombstone has none.
      CONSTRAINT comment_body_check CHECK (CASE
        WHEN deleted_at IS NULL THEN
          body IS NOT NULL AND body_text IS NOT NULL AND jsonb_typeof(body) = 'object'
          AND octet_length(body::text) <= ${sql.lit(BODY_PRINTED_MAX)}
          AND octet_length(body_text) <= ${sql.lit(BODY_PRINTED_MAX)}
        ELSE body IS NULL AND body_text IS NULL
      END),
      -- deleted_by only with deleted_at, and always with it; a reason only on a tombstone.
      CONSTRAINT comment_deleted_check CHECK ((deleted_at IS NULL) = (deleted_by IS NULL)),
      CONSTRAINT comment_deleted_cause_check CHECK (deleted_cause IS NULL OR CASE
        WHEN deleted_at IS NULL THEN false
        ELSE revision_cause_valid(deleted_cause)
      END),
      CONSTRAINT comment_item_fkey FOREIGN KEY (workspace_id, hub_id, item_id)
        REFERENCES item (workspace_id, hub_id, id) ON DELETE CASCADE,
      CONSTRAINT comment_author_fkey FOREIGN KEY (workspace_id, author)
        REFERENCES principal (workspace_id, id),
      CONSTRAINT comment_deleted_by_fkey FOREIGN KEY (workspace_id, deleted_by)
        REFERENCES principal (workspace_id, id)
    );
    -- An item's comments in order (the list, activity, and the item delete's cascade).
    CREATE INDEX comment_item_idx ON comment (workspace_id, item_id, seq);
    CREATE UNIQUE INDEX comment_client_mutation_key
      ON comment (workspace_id, author, client_mutation_id)
      WHERE client_mutation_id IS NOT NULL;

    CREATE TABLE comment_mention (
      workspace_id  text   NOT NULL REFERENCES workspace (id),
      principal_id  text   NOT NULL,
      seq           bigint NOT NULL CHECK (seq >= 1),
      comment_id    text   NOT NULL,
      hub_id        text   NOT NULL,
      PRIMARY KEY (workspace_id, principal_id, seq, comment_id),
      CONSTRAINT comment_mention_comment_key UNIQUE (workspace_id, comment_id, principal_id),
      CONSTRAINT comment_mention_comment_fkey FOREIGN KEY (workspace_id, hub_id, comment_id)
        REFERENCES comment (workspace_id, hub_id, id) ON DELETE CASCADE,
      CONSTRAINT comment_mention_principal_fkey FOREIGN KEY (workspace_id, principal_id)
        REFERENCES principal (workspace_id, id)
    );

    CREATE TABLE comment_reaction (
      workspace_id  text        NOT NULL REFERENCES workspace (id),
      comment_id    text        NOT NULL,
      kind          text        NOT NULL CHECK (kind IN ('agree', 'seen')),
      principal_id  text        NOT NULL,
      at            timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (workspace_id, comment_id, kind, principal_id),
      CONSTRAINT comment_reaction_comment_fkey FOREIGN KEY (workspace_id, comment_id)
        REFERENCES comment (workspace_id, id) ON DELETE CASCADE,
      CONSTRAINT comment_reaction_principal_fkey FOREIGN KEY (workspace_id, principal_id)
        REFERENCES principal (workspace_id, id)
    );

    -- Row rules a policy can't express (D94). Skips roles RLS does not apply to.
    CREATE FUNCTION comment_guard() RETURNS trigger
    LANGUAGE plpgsql SET search_path = public, pg_temp
    AS $$
    BEGIN
      IF NOT row_security_active('comment') THEN RETURN NEW; END IF;
      IF (NEW.workspace_id, NEW.id, NEW.hub_id, NEW.item_id, NEW.seq, NEW.author,
          NEW.created_at, NEW.client_mutation_id)
           IS DISTINCT FROM
         (OLD.workspace_id, OLD.id, OLD.hub_id, OLD.item_id, OLD.seq, OLD.author,
          OLD.created_at, OLD.client_mutation_id) THEN
        RAISE EXCEPTION 'a comment keeps its item, place, author and creation'
          USING ERRCODE = '42501';
      END IF;
      IF OLD.deleted_at IS NOT NULL THEN
        RAISE EXCEPTION 'a deleted comment stays deleted' USING ERRCODE = '42501';
      END IF;
      IF NEW.changed_seq <= OLD.changed_seq THEN
        RAISE EXCEPTION 'every change to a comment takes a new seq' USING ERRCODE = '42501';
      END IF;
      IF NEW.deleted_at IS NOT NULL THEN
        IF NEW.deleted_by IS DISTINCT FROM rls_principal() THEN
          RAISE EXCEPTION 'a delete names its caller as deleted_by' USING ERRCODE = '42501';
        END IF;
      ELSIF OLD.author IS DISTINCT FROM rls_principal() THEN
        RAISE EXCEPTION 'only the author edits a comment' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END
    $$;
    CREATE TRIGGER comment_guard BEFORE UPDATE ON comment
      FOR EACH ROW EXECUTE FUNCTION comment_guard();

    -- Adds (p_on) or removes the caller's reaction of one kind, and bumps the comment when that
    -- changed something (D98). Returns the comment's new changed_seq, or null when nothing
    -- changed (no number is taken). The comment is always looked up in rls_workspace(): IDs
    -- repeat across workspaces. Lock order as at the top of this migration.
    CREATE FUNCTION set_reaction(p_comment_id text, p_kind text, p_on boolean) RETURNS bigint
    LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp
    AS $$
    DECLARE
      v_ws      text := rls_workspace();
      v_me      text := rls_principal();
      v_hub     text;
      v_item    text;
      v_deleted timestamptz;
      v_changed int;
      v_seq     bigint;
    BEGIN
      IF p_kind IS NULL OR p_kind NOT IN ('agree', 'seen') OR p_on IS NULL THEN
        RAISE EXCEPTION 'a reaction is agree or seen, on or off' USING ERRCODE = '22023';
      END IF;
      IF NOT rls_member() THEN
        RAISE EXCEPTION 'comment not found' USING ERRCODE = '16B09';
      END IF;
      SELECT c.hub_id, c.item_id INTO v_hub, v_item FROM comment c
      WHERE c.workspace_id = v_ws AND c.id = p_comment_id;
      IF v_hub IS NULL OR NOT (v_hub = ANY (rls_hubs(1))) THEN
        RAISE EXCEPTION 'comment not found' USING ERRCODE = '16B09';
      END IF;

      PERFORM 1 FROM hub_grant g
      WHERE g.workspace_id = v_ws AND g.hub_id = v_hub AND g.principal_id = v_me
      FOR SHARE;
      IF NOT (v_hub = ANY (rls_hubs(2))) THEN
        RAISE EXCEPTION 'reacting needs commenter or above' USING ERRCODE = '42501';
      END IF;
      PERFORM 1 FROM item i WHERE i.workspace_id = v_ws AND i.id = v_item FOR KEY SHARE;
      PERFORM 1 FROM workspace w WHERE w.id = v_ws FOR NO KEY UPDATE;
      SELECT c.deleted_at INTO v_deleted FROM comment c
      WHERE c.workspace_id = v_ws AND c.id = p_comment_id
      FOR NO KEY UPDATE;
      -- Gone with its item since the first read.
      IF NOT FOUND THEN
        RAISE EXCEPTION 'comment not found' USING ERRCODE = '16B09';
      END IF;
      IF v_deleted IS NOT NULL THEN
        RAISE EXCEPTION 'comment deleted' USING ERRCODE = '16B10';
      END IF;

      IF p_on THEN
        INSERT INTO comment_reaction (workspace_id, comment_id, kind, principal_id)
        VALUES (v_ws, p_comment_id, p_kind, v_me)
        ON CONFLICT DO NOTHING;
      ELSE
        DELETE FROM comment_reaction r
        WHERE r.workspace_id = v_ws AND r.comment_id = p_comment_id
          AND r.kind = p_kind AND r.principal_id = v_me;
      END IF;
      GET DIAGNOSTICS v_changed = ROW_COUNT;
      IF v_changed = 0 THEN RETURN NULL; END IF;

      UPDATE workspace w SET next_revision_seq = w.next_revision_seq + 1
      WHERE w.id = v_ws
      RETURNING w.next_revision_seq - 1 INTO v_seq;
      UPDATE comment c SET changed_seq = v_seq
      WHERE c.workspace_id = v_ws AND c.id = p_comment_id;
      RETURN v_seq;
    END
    $$;

    -- Names and kinds of principals of the caller's workspace, for an active member (D106).
    CREATE FUNCTION principal_refs(p_ids text[])
    RETURNS TABLE (id text, name text, kind text)
    LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp
    AS $$
    BEGIN
      IF cardinality(p_ids) > 1000 THEN
        RAISE EXCEPTION 'at most 1000 principals at once' USING ERRCODE = '22023';
      END IF;
      RETURN QUERY
        SELECT p.id, p.name, p.kind FROM principal p
        WHERE rls_member() AND p.workspace_id = rls_workspace() AND p.id = ANY (p_ids)
        ORDER BY p.id;
    END
    $$;

    -- The description attribute (D101), as the title attribute in 0009.
    ALTER TABLE folder
      ADD COLUMN description_attribute_id text,
      ADD CONSTRAINT folder_description_hub_check
        CHECK (description_attribute_id IS NULL OR parent_id IS NULL),
      ADD CONSTRAINT folder_description_attribute_fkey
        FOREIGN KEY (workspace_id, hub_id, description_attribute_id)
        REFERENCES attribute (workspace_id, hub_id, id)
        ON DELETE SET NULL (description_attribute_id);
    -- The SET NULL above looks hub rows up by their description attribute.
    CREATE INDEX folder_description_attribute_idx
      ON folder (workspace_id, hub_id, description_attribute_id)
      WHERE description_attribute_id IS NOT NULL;

    CREATE FUNCTION folder_description_check() RETURNS trigger
    LANGUAGE plpgsql SET search_path = public, pg_temp
    AS $$
    BEGIN
      IF NEW.description_attribute_id IS NOT NULL AND NOT EXISTS (
           SELECT 1 FROM attribute a
           WHERE a.workspace_id = NEW.workspace_id AND a.hub_id = NEW.hub_id
             AND a.id = NEW.description_attribute_id AND a.type = 'rich_text') THEN
        RAISE EXCEPTION 'the description attribute must be a rich text attribute of the hub'
          USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END
    $$;
    CREATE TRIGGER folder_description_check
      BEFORE INSERT OR UPDATE OF description_attribute_id ON folder
      FOR EACH ROW EXECUTE FUNCTION folder_description_check();

    -- An attribute named as a description stays rich text. The API can't change a type at all
    -- (D51), so this only binds the owner.
    CREATE FUNCTION attribute_description_type_check() RETURNS trigger
    LANGUAGE plpgsql SET search_path = public, pg_temp
    AS $$
    BEGIN
      IF NEW.type <> 'rich_text' AND EXISTS (
           SELECT 1 FROM folder f
           WHERE f.workspace_id = NEW.workspace_id AND f.hub_id = NEW.hub_id
             AND f.description_attribute_id = NEW.id) THEN
        RAISE EXCEPTION 'a description attribute must stay rich text' USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END
    $$;
    CREATE TRIGGER attribute_description_type_check BEFORE UPDATE OF type ON attribute
      FOR EACH ROW EXECUTE FUNCTION attribute_description_type_check();
  `.execute(db)

  await FOLDER_GUARD_0020.execute(db)
  await WORKSPACE_GUARD_0020.execute(db)

  // Trigger functions are never called directly, but PUBLIC's EXECUTE is the default.
  for (const fn of [
    'comment_guard()',
    'folder_description_check()',
    'attribute_description_type_check()',
  ]) {
    await sql.raw(`REVOKE ALL ON FUNCTION ${fn} FROM PUBLIC`).execute(db)
  }
  for (const fn of ['set_reaction(text, text, boolean)', 'principal_refs(text[])']) {
    await sql.raw(`REVOKE ALL ON FUNCTION ${fn} FROM PUBLIC`).execute(db)
    await sql.raw(`GRANT EXECUTE ON FUNCTION ${fn} TO sixteenbit_app`).execute(db)
  }

  await sql`
    GRANT UPDATE (description_attribute_id) ON folder TO sixteenbit_app;
    GRANT SELECT, INSERT ON comment TO sixteenbit_app;
    GRANT UPDATE (changed_seq, body, body_text, edited_at, deleted_at, deleted_by, deleted_cause)
      ON comment TO sixteenbit_app;
    GRANT SELECT, INSERT, DELETE ON comment_mention TO sixteenbit_app;
    GRANT SELECT, DELETE ON comment_reaction TO sixteenbit_app;

    ALTER TABLE comment ENABLE ROW LEVEL SECURITY;
    ALTER TABLE comment_mention ENABLE ROW LEVEL SECURITY;
    ALTER TABLE comment_reaction ENABLE ROW LEVEL SECURITY;

    -- Commenters take the revision counter too (D95).
    ALTER POLICY workspace_update ON workspace
      USING (id = rls_workspace()
             AND ((SELECT rls_admin()) OR cardinality((SELECT rls_hubs(2))) > 0));

    -- Comments follow their hub, as items do. The foreign key to item holds hub_id to the
    -- item's hub, so a commenter of one hub can't comment on another's items.
    CREATE POLICY comment_read ON comment FOR SELECT
      USING (workspace_id = rls_workspace() AND hub_id = ANY ((SELECT rls_hubs(1))::text[]));
    CREATE POLICY comment_insert ON comment FOR INSERT
      WITH CHECK (workspace_id = rls_workspace() AND hub_id = ANY ((SELECT rls_hubs(2))::text[])
                  AND author = rls_principal()
                  AND changed_seq = seq AND edited_at IS NULL
                  AND deleted_at IS NULL AND deleted_cause IS NULL);
    -- Own comments at commenter and up; anyone's for a hub admin, which comment_guard limits to
    -- a tombstone. USING and WITH CHECK alike, so nobody else can even lock a comment.
    CREATE POLICY comment_update ON comment FOR UPDATE
      USING (workspace_id = rls_workspace()
             AND ((author = rls_principal() AND hub_id = ANY ((SELECT rls_hubs(2))::text[]))
                  OR hub_id = ANY ((SELECT rls_hubs(4))::text[])))
      WITH CHECK (workspace_id = rls_workspace()
                  AND ((author = rls_principal() AND hub_id = ANY ((SELECT rls_hubs(2))::text[]))
                       OR hub_id = ANY ((SELECT rls_hubs(4))::text[])));

    -- hub_id is the comment's (comment_mention_comment_fkey). Written only on the caller's own
    -- live comment, at its current changed_seq: the create, or the edit that adds the mention.
    CREATE POLICY comment_mention_read ON comment_mention FOR SELECT
      USING (workspace_id = rls_workspace() AND hub_id = ANY ((SELECT rls_hubs(1))::text[]));
    CREATE POLICY comment_mention_insert ON comment_mention FOR INSERT
      WITH CHECK (workspace_id = rls_workspace()
                  AND hub_id = ANY ((SELECT rls_hubs(2))::text[])
                  AND EXISTS (
                    SELECT 1 FROM comment c
                    WHERE c.workspace_id = comment_mention.workspace_id
                      AND c.id = comment_mention.comment_id
                      AND c.hub_id = comment_mention.hub_id
                      AND c.author = rls_principal() AND c.deleted_at IS NULL
                      AND c.changed_seq = comment_mention.seq));
    CREATE POLICY comment_mention_delete_own ON comment_mention FOR DELETE
      USING (workspace_id = rls_workspace()
             AND hub_id = ANY ((SELECT rls_hubs(2))::text[])
             AND EXISTS (
               SELECT 1 FROM comment c
               WHERE c.workspace_id = comment_mention.workspace_id
                 AND c.id = comment_mention.comment_id
                 AND c.author = rls_principal() AND c.deleted_at IS NULL));
    -- Clearing a deleted comment's mentions, by whoever deleted it (only its author or a hub
    -- admin can, comment_guard), or anyone at commenter and up afterwards: nothing is lost.
    CREATE POLICY comment_mention_clear ON comment_mention FOR DELETE
      USING (workspace_id = rls_workspace()
             AND hub_id = ANY ((SELECT rls_hubs(2))::text[])
             AND EXISTS (
               SELECT 1 FROM comment c
               WHERE c.workspace_id = comment_mention.workspace_id
                 AND c.id = comment_mention.comment_id AND c.deleted_at IS NOT NULL));

    -- Reactions follow their comment (the subquery is itself under comment_read). Written only
    -- by set_reaction; a deleted comment's are cleared like its mentions.
    CREATE POLICY comment_reaction_read ON comment_reaction FOR SELECT
      USING (workspace_id = rls_workspace() AND EXISTS (
        SELECT 1 FROM comment c
        WHERE c.workspace_id = comment_reaction.workspace_id
          AND c.id = comment_reaction.comment_id));
    CREATE POLICY comment_reaction_clear ON comment_reaction FOR DELETE
      USING (workspace_id = rls_workspace() AND EXISTS (
        SELECT 1 FROM comment c
        WHERE c.workspace_id = comment_reaction.workspace_id
          AND c.id = comment_reaction.comment_id AND c.deleted_at IS NOT NULL
          AND c.hub_id = ANY ((SELECT rls_hubs(2))::text[])));
  `.execute(db)
}

/**
 * Drops every comment, mention and reaction and each hub's description attribute setting, and
 * restores workspace_guard, the workspace_update policy and folder_guard as 0008 and 0016 left
 * them.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER POLICY workspace_update ON workspace
      USING (id = rls_workspace()
             AND ((SELECT rls_admin()) OR cardinality((SELECT rls_hubs(3))) > 0));
    REVOKE UPDATE (description_attribute_id) ON folder FROM sixteenbit_app;
    DROP TABLE comment_reaction;
    DROP TABLE comment_mention;
    DROP TABLE comment;
    DROP FUNCTION comment_guard();
    DROP FUNCTION set_reaction(text, text, boolean);
    DROP FUNCTION principal_refs(text[]);
    DROP TRIGGER attribute_description_type_check ON attribute;
    DROP TRIGGER folder_description_check ON folder;
    DROP FUNCTION attribute_description_type_check();
    DROP FUNCTION folder_description_check();
  `.execute(db)
  await WORKSPACE_GUARD_0008.execute(db)
  // Before the column goes: the 0020 body names it.
  await FOLDER_GUARD_0016.execute(db)
  await sql`
    DROP INDEX folder_description_attribute_idx;
    ALTER TABLE folder
      DROP CONSTRAINT folder_description_attribute_fkey,
      DROP CONSTRAINT folder_description_hub_check,
      DROP COLUMN description_attribute_id;
  `.execute(db)
}
