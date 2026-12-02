import { sql, type Kysely } from 'kysely'

// Neighbours' hidden count (D67, #206). Row-level security shows a `link` row only with its
// source item, so links into a readable item from items the caller can't read are invisible to
// the API role, as for backlinks. `hidden_neighbours` counts the distinct items one step of the
// walk reaches from `p_items` that the caller can't read, up to `p_cap`, and returns a number
// only; their IDs stay hidden.
//
// - Only the items of `p_items` the caller can read are walked from, so the function can't be
//   asked about an item the caller can't see (it would count nothing).
// - `p_out` follows the items' own relation values, `p_in` links to them, both may be set; a
//   reached item is counted once whichever way it was reached.
// - `p_attributes` null follows every relation; otherwise only those of them the caller can
//   read, so a hidden hub's attribute follows nothing (the API refuses those first anyway).
// - A link to an item that is gone can't exist (`link`'s foreign keys cascade), so every
//   reached ID is an item.
//
// The same caveat as `hidden_backlinks` and `item_index_read` (0017): it repeats `item_read`'s
// predicate (`rls_hubs(1)`), so folder grants that narrow `item_read` (D27, D54) must change it
// in the same migration.

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE FUNCTION hidden_neighbours(
      p_items text[], p_out boolean, p_in boolean, p_attributes text[], p_cap int
    ) RETURNS int
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
    AS $$
      WITH hubs AS (SELECT rls_hubs(1) AS ids),
      src AS (
        SELECT s.id FROM item s, hubs
        WHERE s.workspace_id = rls_workspace() AND s.id = ANY (p_items)
          AND s.hub_id = ANY (hubs.ids)
      ),
      followed AS (
        SELECT a.id FROM attribute a, hubs
        WHERE a.workspace_id = rls_workspace() AND a.id = ANY (p_attributes)
          AND a.hub_id = ANY (hubs.ids)
      ),
      reached AS (
        SELECT l.to_item AS id FROM link l JOIN src ON l.from_item = src.id
        WHERE p_out AND l.workspace_id = rls_workspace()
          AND (p_attributes IS NULL OR l.attribute_id IN (SELECT id FROM followed))
        UNION
        SELECT l.from_item FROM link l JOIN src ON l.to_item = src.id
        WHERE p_in AND l.workspace_id = rls_workspace()
          AND (p_attributes IS NULL OR l.attribute_id IN (SELECT id FROM followed))
      )
      SELECT count(*)::int FROM (
        SELECT 1 FROM reached r
        JOIN item h ON h.workspace_id = rls_workspace() AND h.id = r.id, hubs
        WHERE NOT (h.hub_id = ANY (hubs.ids))
        LIMIT greatest(p_cap, 0)
      ) x
    $$;
    REVOKE ALL ON FUNCTION hidden_neighbours(text[], boolean, boolean, text[], int) FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION hidden_neighbours(text[], boolean, boolean, text[], int)
      TO sixteenbit_app;
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP FUNCTION hidden_neighbours(text[], boolean, boolean, text[], int)`.execute(db)
}
