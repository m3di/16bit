import { sql, type Kysely } from 'kysely'

// M7-04 (D109): rotating a webhook's secret without the API ever reading one.
//
// Rotate keeps the replaced secret signing as a second `v1=` for 24 hours, so the old
// ciphertext must move from `secret` to `previous_secret`. 0022 gives the API role no SELECT on
// either column, and Postgres needs SELECT on a column that a SET expression reads, so
// `SET previous_secret = secret` is refused and the API has no other way to the old value.
//
// `webhook_rotate` (BEFORE UPDATE, after `webhook_guard` by name) does the move: whenever an
// update changes `secret`, the old `secret` becomes `previous_secret`, whatever the statement
// set there. A trigger reads OLD's columns without column privileges, so nothing is granted and
// no read can return a secret. The statement still sets `previous_secret_until` (the check
// constraint wants it with `previous_secret`) and the next `version` (`webhook_guard`).
// Rotating again within the 24 hours drops the oldest, as `rotateWebhookSchema` says.
//
// Compatible with the release before it (D108): only a new trigger, and that release never
// updates `secret`.

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE FUNCTION webhook_rotate() RETURNS trigger
    LANGUAGE plpgsql SET search_path = public, pg_temp
    AS $$
    BEGIN
      IF NEW.secret IS DISTINCT FROM OLD.secret THEN
        NEW.previous_secret := OLD.secret;
      END IF;
      RETURN NEW;
    END
    $$;
    CREATE TRIGGER webhook_rotate BEFORE UPDATE OF secret ON webhook
      FOR EACH ROW EXECUTE FUNCTION webhook_rotate();
    REVOKE ALL ON FUNCTION webhook_rotate() FROM PUBLIC;
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TRIGGER webhook_rotate ON webhook;
    DROP FUNCTION webhook_rotate();
  `.execute(db)
}
