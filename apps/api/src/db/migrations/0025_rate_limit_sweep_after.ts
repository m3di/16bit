import { sql, type Kysely } from 'kysely'

// rate_limit_hit() counts first, then sweeps (BLD-73, D107). 0022's function swept expired
// buckets before its upsert, so a call could hold a swept bucket while its upsert waited on its
// own: two calls, or a call and any other session, could each wait on a row the other held, and
// Postgres aborted one as a deadlock (the API retried it once). Here the upsert comes first, so
// the call waits on nothing while holding a lock; the sweep after it takes only buckets no one
// else has locked (SKIP LOCKED) and so never waits. The API calls the function as a statement
// of its own, so the upsert's row lock is the first lock of its transaction: it can wait, but it
// can't close a cycle. Its own bucket is never swept: the upsert just moved its `resets_at`
// past `now()`.
//
// CREATE OR REPLACE keeps the owner and the grants (EXECUTE to sixteenbit_app only). Down
// restores 0022's function exactly, whitespace included.
//
// Compatible with the release before it (D108): the same signature and answers.

const RATE_LIMIT_HIT_0025 = sql`
    CREATE OR REPLACE FUNCTION rate_limit_hit(p_scope text, p_key_hash text, p_max int,
                                              p_window_seconds int) RETURNS int
    LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp
    AS $$
    DECLARE
      v_hits   int;
      v_resets timestamptz;
    BEGIN
      IF p_max IS NULL OR p_max < 1 OR p_window_seconds IS NULL
         OR p_window_seconds NOT BETWEEN 1 AND 86400 THEN
        RAISE EXCEPTION 'a limit is 1 or more hits per 1 to 86400 seconds' USING ERRCODE = '22023';
      END IF;
      -- Count first: the only statement here that can wait, while holding no other lock.
      INSERT INTO rate_limit_bucket AS b (scope, key_hash, hits, resets_at)
      VALUES (p_scope, p_key_hash, 1, now() + make_interval(secs => p_window_seconds))
      ON CONFLICT (scope, key_hash) DO UPDATE SET
        hits = CASE WHEN b.resets_at <= now() THEN 1 ELSE least(b.hits + 1, 1000000000) END,
        resets_at = CASE WHEN b.resets_at <= now() THEN EXCLUDED.resets_at ELSE b.resets_at END
      RETURNING b.hits, b.resets_at INTO v_hits, v_resets;
      -- Then sweep up to 100 expired buckets that no one else holds; never waits.
      DELETE FROM rate_limit_bucket b
      WHERE (b.scope, b.key_hash) IN (
        SELECT s.scope, s.key_hash FROM rate_limit_bucket s
        WHERE s.resets_at <= now()
        ORDER BY s.resets_at
        LIMIT 100
        FOR UPDATE SKIP LOCKED);
      IF v_hits <= p_max THEN RETURN 0; END IF;
      RETURN greatest(1, ceil(extract(epoch FROM v_resets - now()))::int);
    END
    $$;
`

/** rate_limit_hit exactly as 0022 created it. */
const RATE_LIMIT_HIT_0022 = sql`
    CREATE OR REPLACE FUNCTION rate_limit_hit(p_scope text, p_key_hash text, p_max int,
                                   p_window_seconds int) RETURNS int
    LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp
    AS $$
    DECLARE
      v_hits   int;
      v_resets timestamptz;
    BEGIN
      IF p_max IS NULL OR p_max < 1 OR p_window_seconds IS NULL
         OR p_window_seconds NOT BETWEEN 1 AND 86400 THEN
        RAISE EXCEPTION 'a limit is 1 or more hits per 1 to 86400 seconds' USING ERRCODE = '22023';
      END IF;
      DELETE FROM rate_limit_bucket b
      WHERE (b.scope, b.key_hash) IN (
        SELECT s.scope, s.key_hash FROM rate_limit_bucket s
        WHERE s.resets_at <= now()
        ORDER BY s.resets_at
        LIMIT 100
        FOR UPDATE SKIP LOCKED);
      INSERT INTO rate_limit_bucket AS b (scope, key_hash, hits, resets_at)
      VALUES (p_scope, p_key_hash, 1, now() + make_interval(secs => p_window_seconds))
      ON CONFLICT (scope, key_hash) DO UPDATE SET
        hits = CASE WHEN b.resets_at <= now() THEN 1 ELSE least(b.hits + 1, 1000000000) END,
        resets_at = CASE WHEN b.resets_at <= now() THEN EXCLUDED.resets_at ELSE b.resets_at END
      RETURNING b.hits, b.resets_at INTO v_hits, v_resets;
      IF v_hits <= p_max THEN RETURN 0; END IF;
      RETURN greatest(1, ceil(extract(epoch FROM v_resets - now()))::int);
    END
    $$;
`

export async function up(db: Kysely<unknown>): Promise<void> {
  await RATE_LIMIT_HIT_0025.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await RATE_LIMIT_HIT_0022.execute(db)
}
