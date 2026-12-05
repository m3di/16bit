import { sql, type Kysely } from 'kysely'

// Many revision numbers in one UPDATE (#134). Removing an option or an attribute (#112) strips
// values from up to MAX_REMOVAL_ITEMS (10,000) items and appends one revision each, but
// `workspace_guard` (0008, 0020) lets `next_revision_seq` move only one step per UPDATE, so
// `appendRevisions` took N numbers with N UPDATEs in a DO loop. Here the guard also lets a hub
// admin (of any hub of the workspace, `rls_hubs(4)`, the role a removal needs) move it by 2 to
// 10,000 at once; everyone else still moves it one step, and only commenters and up (D95).
//
// The bound keeps the counter from being pushed far ahead by one statement; a hub admin could
// already push it one step per UPDATE, as often as they like, so it adds nothing they couldn't
// do before. The workspace_update policy is unchanged (0020: `rls_hubs(2)`).
//
// The 10,000 is MAX_REMOVAL_ITEMS in core: raising that cap needs a new migration raising this.
//
// Down restores 0020's function exactly, whitespace included.

const WORKSPACE_GUARD_0023 = sql`
  CREATE OR REPLACE FUNCTION workspace_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = public, pg_temp
  AS $$
  DECLARE
    steps bigint := NEW.next_revision_seq - OLD.next_revision_seq;
  BEGIN
    IF NOT row_security_active('workspace') THEN RETURN NEW; END IF;
    -- Item writes (editor and up) and comment writes (commenter and up, D95) take one number;
    -- a hub admin's option or attribute removal takes one per stripped item (#134).
    IF steps IS DISTINCT FROM 0
       AND NOT ((steps = 1 AND cardinality(rls_hubs(2)) > 0)
                OR (steps BETWEEN 2 AND 10000 AND cardinality(rls_hubs(4)) > 0)) THEN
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

/** workspace_guard exactly as 0020 created it. */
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

export async function up(db: Kysely<unknown>): Promise<void> {
  await WORKSPACE_GUARD_0023.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await WORKSPACE_GUARD_0020.execute(db)
}
