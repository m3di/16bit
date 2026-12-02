import { sql, type Kysely } from 'kysely'

// Which mentioned IDs are active principals (D97, BLD-55). A mention of an unknown or removed
// ID is 422 `invalid_mention`, but an agent reads only its own `principal` row and
// `principal_refs()` (0020) answers removed members too, so the API could not tell an agent's
// mention of a removed member from one of an active principal.
//
// `active_principals(ids)`, SECURITY DEFINER, returns those of `ids` that are active principals
// of the caller's workspace (`removed_at` null), and nothing else: no name, no kind, no removal
// date. That is exactly what the 422 itself tells a commenter (docs/ROLES.md: "a mention also
// confirms that an ID is an active principal"), so it answers only to a member who may comment
// somewhere (`rls_hubs(2)` not empty, as `workspace_update` in 0020), the only callers who can
// mention. At most 1,000 IDs a call, as `principal_refs()`; a comment holds at most 20.
//
// `principal_refs()` stays as merged: responses still name removed authors and reactors (D106).

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE FUNCTION active_principals(p_ids text[])
    RETURNS SETOF text
    LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp
    AS $$
    BEGIN
      IF cardinality(p_ids) > 1000 THEN
        RAISE EXCEPTION 'at most 1000 principals at once' USING ERRCODE = '22023';
      END IF;
      RETURN QUERY
        SELECT p.id FROM principal p
        WHERE rls_member() AND cardinality(rls_hubs(2)) > 0
          AND p.workspace_id = rls_workspace() AND p.id = ANY (p_ids) AND p.removed_at IS NULL
        ORDER BY p.id;
    END
    $$;
    REVOKE ALL ON FUNCTION active_principals(text[]) FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION active_principals(text[]) TO sixteenbit_app;
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP FUNCTION active_principals(text[])`.execute(db)
}
