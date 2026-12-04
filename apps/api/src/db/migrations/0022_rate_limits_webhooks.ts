import { sql, type Kysely } from 'kysely'

// M7 (M7-01, D107, D109): the sign-in rate limits in Postgres, and webhooks with their outbox.
//
// - `rate_limit_bucket` (D107): one fixed-window counter per `(scope, key_hash)`, shared by every
//   API instance, so N instances don't multiply the sign-in budget by N. Installation-level and
//   outside row-level security, like `account` and `session` (D46): sign-in happens before the
//   caller has a workspace. `key_hash` is the hex SHA-256 the API computes of the key (an IP, an
//   email, a login), so no email or address is stored. `scope` names the limit
//   (`sign_in_ip`, `sign_in_email`, ...), checked only for its form so a new limit needs no
//   migration. The app role has no grant on the table: `rate_limit_hit()` is the only way in.
// - `rate_limit_hit(scope, key_hash, max, window_seconds)`, SECURITY DEFINER: counts one hit
//   and answers the seconds to wait (0: within the limit). The same call sweeps up to 100
//   expired buckets of any scope (SKIP LOCKED, so two calls never wait on each other's sweep),
//   so there is no expiry job (D74). An expired bucket starts a new window on its next hit.
// - `webhook` (D109): one hub's webhook. `secret` and `previous_secret` are AES-256-GCM
//   ciphertexts under the operator's `WEBHOOK_SECRET_KEY` (IV, ciphertext and tag, as the API
//   packs them); the app role has no SELECT on either column, so no API read can return them,
//   and only `webhook_lease()` hands them to the delivery loop. `cursor_seq` is the workspace
//   `seq` up to which changes have been enqueued; it only grows. `delivering_until` is the
//   lease. `delivers_as` is the hub admin whose reach deliveries are read with: its creator,
//   then whoever resumed it last. `version` moves with every change to what a hub admin sees
//   or sets, never with the loop's own bookkeeping (`cursor_seq`, `delivering_until`), so a
//   hub admin's edit is not a 409 just because a delivery went out.
// - `webhook_delivery` (D109): the outbox, one row per webhook and change `seq`. `body` is the
//   `webhookEventSchema` JSON as enqueued, so a retry sends the same bytes. Pending until a 2xx
//   (`delivered_at`); a pending row always has `next_attempt_at`. Delivered rows older than
//   seven days are deleted by the delivery loop as it goes; pending ones stay until sent.
// - Row-level security: both tables belong to the hub's admins (`rls_hubs(4)`, which agents
//   never reach, D28). The delivery loop reads and writes them as `delivers_as`, under that
//   principal's row-level security, so a delivery never carries what that hub admin can't read.
// - `webhook_guard` and `webhook_delivery_guard`, BEFORE UPDATE, skipping roles RLS does not
//   apply to, as the guards in 0008 and 0020 do.
// - `webhook_lease(lease_seconds, limit)`, SECURITY DEFINER: the delivery loop's only read
//   across workspaces. It takes active webhooks whose lease is free and that have work (a
//   pending delivery due now, or a workspace `seq` past `cursor_seq`), SKIP LOCKED so
//   instances never take the same one, sets their lease in this one statement, and returns
//   them with their secrets (the previous one only while it still signs). A candidate whose
//   `delivers_as` is no longer an active hub admin of the hub is paused (`access_lost`)
//   instead of leased. It holds no lock past its own statement: the HTTP request runs outside
//   any transaction. It scans `webhook` without an index of its own: every index of a
//   workspace-scoped table leads with `workspace_id` (migrations.test.ts), and a few webhooks
//   per hub (`MAX_WEBHOOKS_PER_HUB`) keep the table small.
//
// Errors the functions raise, for the API to map:
//   22023  an argument out of range                                   -> 500 (a bug)
//
// Compatible with the release before it (D108): only new tables and functions.

/** Must match `WEBHOOK_EVENTS` in packages/core (rate-limits-webhooks-schema.test.ts). */
const WEBHOOK_EVENTS = [
  'item.created',
  'item.changed',
  'item.deleted',
  'comment.created',
  'comment.changed',
  'comment.deleted',
] as const
/** Must match `WEBHOOK_PAUSE_REASONS` in packages/core. */
const WEBHOOK_PAUSE_REASONS = ['manual', 'failing', 'access_lost'] as const

const textArray = (values: readonly string[]) =>
  sql.raw(`ARRAY[${values.map((v) => `'${v}'`).join(', ')}]::text[]`)
const textList = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(', '))

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE rate_limit_bucket (
      scope      text        NOT NULL CHECK (scope ~ '^[a-z][a-z_]{0,31}$'),
      key_hash   text        NOT NULL CHECK (key_hash ~ '^[0-9a-f]{64}$'),
      hits       integer     NOT NULL CHECK (hits >= 1),
      resets_at  timestamptz NOT NULL,
      PRIMARY KEY (scope, key_hash)
    );
    -- The sweep takes the oldest expired buckets first.
    CREATE INDEX rate_limit_bucket_resets_idx ON rate_limit_bucket (resets_at);

    CREATE FUNCTION rate_limit_hit(p_scope text, p_key_hash text, p_max int,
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

    CREATE TABLE webhook (
      workspace_id           text        NOT NULL REFERENCES workspace (id),
      id                     text        NOT NULL,
      hub_id                 text        NOT NULL,
      url                    text        NOT NULL,
      events                 text[]      NOT NULL,
      folder_ids             text[]      NOT NULL DEFAULT '{}',
      secret                 bytea       NOT NULL,
      previous_secret        bytea,
      previous_secret_until  timestamptz,
      status                 text        NOT NULL DEFAULT 'active',
      paused_reason          text,
      paused_at              timestamptz,
      delivers_as            text        NOT NULL,
      cursor_seq             bigint      NOT NULL CHECK (cursor_seq >= 0),
      delivering_until       timestamptz,
      created_by             text        NOT NULL,
      created_at             timestamptz NOT NULL DEFAULT now(),
      updated_at             timestamptz NOT NULL DEFAULT now(),
      version                integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
      PRIMARY KEY (workspace_id, id),
      CONSTRAINT webhook_hub_key UNIQUE (workspace_id, hub_id, id),
      -- Matches only a hub row (a hub is the folder whose id is its hub_id), and goes with it.
      CONSTRAINT webhook_hub_fkey FOREIGN KEY (workspace_id, hub_id, hub_id)
        REFERENCES folder (workspace_id, hub_id, id) ON DELETE CASCADE,
      CONSTRAINT webhook_delivers_as_fkey FOREIGN KEY (workspace_id, delivers_as)
        REFERENCES principal (workspace_id, id),
      CONSTRAINT webhook_created_by_fkey FOREIGN KEY (workspace_id, created_by)
        REFERENCES principal (workspace_id, id),
      -- core's webhookUrlSchema is the real check; this keeps the table to https.
      CONSTRAINT webhook_url_check
        CHECK (url ~ '^https://' AND char_length(url) <= 2048),
      CONSTRAINT webhook_events_check
        CHECK (cardinality(events) BETWEEN 1 AND ${sql.lit(WEBHOOK_EVENTS.length)}
               AND events <@ ${textArray(WEBHOOK_EVENTS)}
               AND array_position(events, NULL) IS NULL),
      CONSTRAINT webhook_folder_ids_check
        CHECK (cardinality(folder_ids) <= 50 AND array_position(folder_ids, NULL) IS NULL),
      -- 12-byte IV and 16-byte tag around the secret's 49 bytes; room for another packing.
      CONSTRAINT webhook_secret_check CHECK (octet_length(secret) BETWEEN 29 AND 512),
      CONSTRAINT webhook_previous_secret_check
        CHECK ((previous_secret IS NULL) = (previous_secret_until IS NULL)
               AND (previous_secret IS NULL OR octet_length(previous_secret) BETWEEN 29 AND 512)),
      CONSTRAINT webhook_status_check CHECK (status IN ('active', 'paused')),
      CONSTRAINT webhook_paused_check
        CHECK ((status = 'paused') = (paused_reason IS NOT NULL)
               AND (paused_reason IS NULL) = (paused_at IS NULL)
               AND (paused_reason IS NULL
                    OR paused_reason IN (${textList(WEBHOOK_PAUSE_REASONS)})))
    );
    -- A hub's webhooks, newest first.
    CREATE INDEX webhook_hub_idx ON webhook (workspace_id, hub_id, created_at DESC, id DESC);

    CREATE TABLE webhook_delivery (
      workspace_id     text        NOT NULL REFERENCES workspace (id),
      hub_id           text        NOT NULL,
      webhook_id       text        NOT NULL,
      seq              bigint      NOT NULL CHECK (seq >= 1),
      event            text        NOT NULL CHECK (event IN (${textList(WEBHOOK_EVENTS)})),
      body             jsonb       NOT NULL CHECK (jsonb_typeof(body) = 'object'),
      attempts         integer     NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      created_at       timestamptz NOT NULL DEFAULT now(),
      last_attempt_at  timestamptz,
      next_attempt_at  timestamptz DEFAULT now(),
      delivered_at     timestamptz,
      response_status  smallint    CHECK (response_status BETWEEN 100 AND 599),
      error            text        CHECK (char_length(error) <= 500),
      PRIMARY KEY (workspace_id, webhook_id, seq),
      -- hub_id is its webhook's, and the deliveries go with the webhook.
      CONSTRAINT webhook_delivery_webhook_fkey FOREIGN KEY (workspace_id, hub_id, webhook_id)
        REFERENCES webhook (workspace_id, hub_id, id) ON DELETE CASCADE,
      CONSTRAINT webhook_delivery_tried_check
        CHECK ((attempts = 0) = (last_attempt_at IS NULL)),
      -- Pending rows wait for a time; delivered ones were tried at least once.
      CONSTRAINT webhook_delivery_state_check
        CHECK ((delivered_at IS NULL) = (next_attempt_at IS NOT NULL)
               AND (delivered_at IS NULL OR attempts >= 1))
    );
    -- A webhook's oldest pending delivery: the one it sends next.
    CREATE INDEX webhook_delivery_pending_idx ON webhook_delivery (workspace_id, webhook_id, seq)
      WHERE delivered_at IS NULL;
    -- Expiring delivered rows (seven days) as the loop goes.
    CREATE INDEX webhook_delivery_delivered_idx
      ON webhook_delivery (workspace_id, webhook_id, delivered_at)
      WHERE delivered_at IS NOT NULL;

    CREATE FUNCTION webhook_guard() RETURNS trigger
    LANGUAGE plpgsql SET search_path = public, pg_temp
    AS $$
    BEGIN
      IF NOT row_security_active('webhook') THEN RETURN NEW; END IF;
      IF (NEW.workspace_id, NEW.id, NEW.hub_id, NEW.created_by, NEW.created_at)
           IS DISTINCT FROM
         (OLD.workspace_id, OLD.id, OLD.hub_id, OLD.created_by, OLD.created_at) THEN
        RAISE EXCEPTION 'a webhook keeps its hub, creator and creation' USING ERRCODE = '42501';
      END IF;
      IF NEW.delivers_as IS DISTINCT FROM OLD.delivers_as
         AND NEW.delivers_as IS DISTINCT FROM rls_principal() THEN
        RAISE EXCEPTION 'a webhook delivers as the hub admin who resumed it'
          USING ERRCODE = '42501';
      END IF;
      IF NEW.cursor_seq < OLD.cursor_seq THEN
        RAISE EXCEPTION 'a webhook''s cursor only moves forward' USING ERRCODE = '42501';
      END IF;
      IF (NEW.url, NEW.events, NEW.folder_ids, NEW.secret, NEW.previous_secret,
          NEW.previous_secret_until, NEW.status, NEW.paused_reason, NEW.paused_at,
          NEW.delivers_as)
           IS DISTINCT FROM
         (OLD.url, OLD.events, OLD.folder_ids, OLD.secret, OLD.previous_secret,
          OLD.previous_secret_until, OLD.status, OLD.paused_reason, OLD.paused_at,
          OLD.delivers_as) THEN
        IF NEW.version <> OLD.version + 1 THEN
          RAISE EXCEPTION 'a change to a webhook takes its next version' USING ERRCODE = '42501';
        END IF;
      ELSIF NEW.version <> OLD.version THEN
        RAISE EXCEPTION 'a webhook''s version moves only with a change' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END
    $$;
    CREATE TRIGGER webhook_guard BEFORE UPDATE ON webhook
      FOR EACH ROW EXECUTE FUNCTION webhook_guard();

    CREATE FUNCTION webhook_delivery_guard() RETURNS trigger
    LANGUAGE plpgsql SET search_path = public, pg_temp
    AS $$
    BEGIN
      IF NOT row_security_active('webhook_delivery') THEN RETURN NEW; END IF;
      IF (NEW.workspace_id, NEW.hub_id, NEW.webhook_id, NEW.seq, NEW.event, NEW.body,
          NEW.created_at)
           IS DISTINCT FROM
         (OLD.workspace_id, OLD.hub_id, OLD.webhook_id, OLD.seq, OLD.event, OLD.body,
          OLD.created_at) THEN
        RAISE EXCEPTION 'a delivery keeps its webhook, change and body' USING ERRCODE = '42501';
      END IF;
      IF OLD.delivered_at IS NOT NULL THEN
        RAISE EXCEPTION 'a delivered delivery stays delivered' USING ERRCODE = '42501';
      END IF;
      IF NEW.attempts < OLD.attempts THEN
        RAISE EXCEPTION 'a delivery''s attempts only grow' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END
    $$;
    CREATE TRIGGER webhook_delivery_guard BEFORE UPDATE ON webhook_delivery
      FOR EACH ROW EXECUTE FUNCTION webhook_delivery_guard();

    -- Leases up to p_limit webhooks that have work, across workspaces, for p_lease_seconds.
    CREATE FUNCTION webhook_lease(p_lease_seconds int, p_limit int)
    RETURNS TABLE (workspace_id text, id text, hub_id text, delivers_as text, url text,
                   events text[], folder_ids text[], cursor_seq bigint, secret bytea,
                   previous_secret bytea, delivering_until timestamptz)
    LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp
    AS $$
    #variable_conflict use_column
    BEGIN
      IF p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 1 AND 300
         OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
        RAISE EXCEPTION 'a lease is 1 to 300 seconds on 1 to 100 webhooks'
          USING ERRCODE = '22023';
      END IF;
      RETURN QUERY
      WITH candidate AS (
        SELECT w.workspace_id, w.id,
               -- "delivers_as is in rls_hubs(4) for this hub", for a principal other than the
               -- caller: rls_hubs() (0008) answers only for rls_principal(). The rank rules are
               -- the same: removed members have none, viewer and finance act as viewer, and agents
               -- are never hub admins (an agent's hub_admin grant would count as editor, and
               -- hub_grant_agent_role_check refuses one anyway). A change to rls_hubs()
               -- changes this too.
               EXISTS (
                 SELECT 1 FROM hub_grant g
                 JOIN principal p ON p.workspace_id = g.workspace_id AND p.id = g.principal_id
                 WHERE g.workspace_id = w.workspace_id AND g.hub_id = w.hub_id
                   AND g.principal_id = w.delivers_as AND g.hub_role = 'hub_admin'
                   AND p.kind = 'user' AND p.removed_at IS NULL
                   AND p.workspace_role NOT IN ('viewer', 'finance')) AS has_access
        FROM webhook w
        WHERE w.status = 'active'
          AND (w.delivering_until IS NULL OR w.delivering_until <= now())
          AND ((SELECT d.next_attempt_at FROM webhook_delivery d
                WHERE d.workspace_id = w.workspace_id AND d.webhook_id = w.id
                  AND d.delivered_at IS NULL
                ORDER BY d.seq LIMIT 1) <= now()
               OR (SELECT ws.next_revision_seq - 1 FROM workspace ws
                   WHERE ws.id = w.workspace_id) > w.cursor_seq)
        ORDER BY w.delivering_until NULLS FIRST, w.workspace_id, w.id
        LIMIT p_limit
        FOR UPDATE OF w SKIP LOCKED
      ),
      lost AS (
        UPDATE webhook w
        SET status = 'paused', paused_reason = 'access_lost', paused_at = now(),
            updated_at = now(), version = w.version + 1
        FROM candidate c
        WHERE w.workspace_id = c.workspace_id AND w.id = c.id AND NOT c.has_access
        RETURNING w.id
      )
      UPDATE webhook w
      SET delivering_until = now() + make_interval(secs => p_lease_seconds)
      FROM candidate c
      WHERE w.workspace_id = c.workspace_id AND w.id = c.id AND c.has_access
      RETURNING w.workspace_id, w.id, w.hub_id, w.delivers_as, w.url, w.events, w.folder_ids,
                w.cursor_seq, w.secret,
                CASE WHEN w.previous_secret_until > now() THEN w.previous_secret END,
                w.delivering_until;
    END
    $$;
  `.execute(db)

  // Trigger functions are never called directly, but PUBLIC's EXECUTE is the default.
  for (const fn of ['webhook_guard()', 'webhook_delivery_guard()']) {
    await sql.raw(`REVOKE ALL ON FUNCTION ${fn} FROM PUBLIC`).execute(db)
  }
  for (const fn of ['rate_limit_hit(text, text, int, int)', 'webhook_lease(int, int)']) {
    await sql.raw(`REVOKE ALL ON FUNCTION ${fn} FROM PUBLIC`).execute(db)
    await sql.raw(`GRANT EXECUTE ON FUNCTION ${fn} TO sixteenbit_app`).execute(db)
  }

  await sql`
    -- No grant on rate_limit_bucket: rate_limit_hit() is the way in. RLS with no policy, as on
    -- deleted_hub, so a grant added by mistake still reads nothing.
    ALTER TABLE rate_limit_bucket ENABLE ROW LEVEL SECURITY;

    -- Every column but the two secrets.
    GRANT SELECT (workspace_id, id, hub_id, url, events, folder_ids, previous_secret_until,
                  status, paused_reason, paused_at, delivers_as, cursor_seq, delivering_until,
                  created_by, created_at, updated_at, version)
      ON webhook TO sixteenbit_app;
    GRANT INSERT, DELETE ON webhook TO sixteenbit_app;
    GRANT UPDATE (url, events, folder_ids, secret, previous_secret, previous_secret_until,
                  status, paused_reason, paused_at, delivers_as, cursor_seq, delivering_until,
                  updated_at, version)
      ON webhook TO sixteenbit_app;
    GRANT SELECT, INSERT, DELETE ON webhook_delivery TO sixteenbit_app;
    GRANT UPDATE (attempts, last_attempt_at, next_attempt_at, delivered_at, response_status,
                  error)
      ON webhook_delivery TO sixteenbit_app;

    ALTER TABLE webhook ENABLE ROW LEVEL SECURITY;
    ALTER TABLE webhook_delivery ENABLE ROW LEVEL SECURITY;

    -- Hub admins only (rls_hubs(4): never an agent, a viewer or finance). A new webhook is
    -- created and delivered as its creator, active.
    CREATE POLICY webhook_read ON webhook FOR SELECT
      USING (workspace_id = rls_workspace() AND hub_id = ANY ((SELECT rls_hubs(4))::text[]));
    CREATE POLICY webhook_insert ON webhook FOR INSERT
      WITH CHECK (workspace_id = rls_workspace() AND hub_id = ANY ((SELECT rls_hubs(4))::text[])
                  AND created_by = rls_principal() AND delivers_as = rls_principal()
                  AND status = 'active' AND version = 1 AND delivering_until IS NULL);
    CREATE POLICY webhook_update ON webhook FOR UPDATE
      USING (workspace_id = rls_workspace() AND hub_id = ANY ((SELECT rls_hubs(4))::text[]))
      WITH CHECK (workspace_id = rls_workspace()
                  AND hub_id = ANY ((SELECT rls_hubs(4))::text[]));
    CREATE POLICY webhook_delete ON webhook FOR DELETE
      USING (workspace_id = rls_workspace() AND hub_id = ANY ((SELECT rls_hubs(4))::text[]));

    -- hub_id is the delivery's webhook's (webhook_delivery_webhook_fkey).
    CREATE POLICY webhook_delivery_read ON webhook_delivery FOR SELECT
      USING (workspace_id = rls_workspace() AND hub_id = ANY ((SELECT rls_hubs(4))::text[]));
    CREATE POLICY webhook_delivery_insert ON webhook_delivery FOR INSERT
      WITH CHECK (workspace_id = rls_workspace()
                  AND hub_id = ANY ((SELECT rls_hubs(4))::text[])
                  AND attempts = 0 AND delivered_at IS NULL);
    CREATE POLICY webhook_delivery_update ON webhook_delivery FOR UPDATE
      USING (workspace_id = rls_workspace() AND hub_id = ANY ((SELECT rls_hubs(4))::text[]))
      WITH CHECK (workspace_id = rls_workspace()
                  AND hub_id = ANY ((SELECT rls_hubs(4))::text[]));
    CREATE POLICY webhook_delivery_delete ON webhook_delivery FOR DELETE
      USING (workspace_id = rls_workspace() AND hub_id = ANY ((SELECT rls_hubs(4))::text[]));
  `.execute(db)
}

/** Drops every webhook, delivery and rate-limit bucket. */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP FUNCTION webhook_lease(int, int);
    DROP TABLE webhook_delivery;
    DROP TABLE webhook;
    DROP FUNCTION webhook_delivery_guard();
    DROP FUNCTION webhook_guard();
    DROP FUNCTION rate_limit_hit(text, text, int, int);
    DROP TABLE rate_limit_bucket;
  `.execute(db)
}
