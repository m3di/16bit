import { sql, type Kysely } from 'kysely'

// M5 (#213, D72): sign-in behind a login gateway. A person's account may carry the login name
// the gateway sends, an invite may be bound to one, and an account that signs in only through
// the gateway has no password.
//
// - `account.external_login text NULL`, unique per installation (`account_external_login_key`),
//   compared exactly, byte for byte under the database's deterministic collation.
// - `invite.external_login text NULL`: an invite only the account with that login can redeem.
// - Both checks follow `externalLoginSchema` in packages/core: 1 to 256 characters (code points),
//   no control characters (Unicode `Cc`), none of JavaScript's `\s` whitespace at either end,
//   the same set as 0015 checks for external keys.
// - `account.password_hash` may be null, but only for an account with an external login
//   (`account_password_or_login_check`). The argon2id check from 0003 still holds when it is set.
// - `redeem_invite` (0004) refuses, with 16B03, an invite bound to a login the account doesn't
//   have, and an unbound invite for an account with no password: such an account exists only
//   through the gateway, and joins only where it was invited by its login (D43, D72). Doing it
//   here, not only in the route, keeps any caller of the function from spending a bound invite
//   with a password account.
// - The API role gets no UPDATE on either column: it has none on `account` (0008) and only
//   `expires_at` on `invite`. A login is set when the account or invite is inserted; attaching
//   one to an existing account is an operator's job, as the table owner.
//
// Nothing is rewritten: both columns are added nullable without a default.

const WHITESPACE = String.raw`[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]`

const loginCheck = (column: string) => sql`
  char_length(${sql.ref(column)}) BETWEEN 1 AND 256
  AND ${sql.ref(column)} !~ ${sql.lit(String.raw`[\u0001-\u001f\u007f-\u009f]`)}
  AND ${sql.ref(column)} !~ ${sql.lit(`^${WHITESPACE}`)}
  AND ${sql.ref(column)} !~ ${sql.lit(`${WHITESPACE}$`)}
`

/** 0004's body, with the login check after the account lock. */
const REDEEM_WITH_LOGIN = sql`
  CREATE OR REPLACE FUNCTION redeem_invite(p_token_hash text, p_account_id text)
  RETURNS TABLE (workspace_id text, principal_id text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
  #variable_conflict use_column
  DECLARE
    inv        invite%ROWTYPE;
    acct       account%ROWTYPE;
    new_id     text := gen_random_uuid()::text;
    log_seq    bigint;
  BEGIN
    SELECT * INTO inv FROM invite i
    WHERE i.token_hash = p_token_hash AND i.used_at IS NULL AND i.expires_at > now()
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'invite not found' USING ERRCODE = '16B01';
    END IF;

    -- Locking the account serialises concurrent redeems by the same account (0004).
    SELECT * INTO acct FROM account a WHERE a.id = p_account_id
    FOR NO KEY UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'account not found' USING ERRCODE = 'no_data_found';
    END IF;

    -- D72: a bound invite is for the account with that login only, and an account without a
    -- password joins only through an invite bound to its login.
    IF inv.external_login IS DISTINCT FROM acct.external_login
       AND (inv.external_login IS NOT NULL OR acct.password_hash IS NULL) THEN
      RAISE EXCEPTION 'invite bound to another login' USING ERRCODE = '16B03';
    END IF;

    IF EXISTS (SELECT 1 FROM principal p
               WHERE p.workspace_id = inv.workspace_id AND p.account_id = p_account_id) THEN
      RAISE EXCEPTION 'already a member' USING ERRCODE = '16B02';
    END IF;

    INSERT INTO principal (workspace_id, id, kind, name, workspace_role, account_id)
    VALUES (inv.workspace_id, new_id, 'user', acct.name, inv.workspace_role, p_account_id);

    UPDATE invite i SET used_at = now()
    WHERE i.workspace_id = inv.workspace_id AND i.id = inv.id;

    UPDATE workspace w SET next_access_seq = w.next_access_seq + 1
    WHERE w.id = inv.workspace_id
    RETURNING w.next_access_seq - 1 INTO log_seq;

    INSERT INTO access_log (workspace_id, seq, actor, action, target, detail)
    VALUES (inv.workspace_id, log_seq, new_id, 'member.join', new_id,
            jsonb_build_object('inviteId', inv.id, 'workspaceRole', inv.workspace_role,
                               'invitedBy', inv.created_by)
            || CASE WHEN inv.external_login IS NULL THEN '{}'::jsonb
                    ELSE jsonb_build_object('externalLogin', inv.external_login) END);

    RETURN QUERY SELECT inv.workspace_id, new_id;
  END
  $$
`

/** 0004's function exactly, for down. */
const REDEEM_0004 = sql`
  CREATE OR REPLACE FUNCTION redeem_invite(p_token_hash text, p_account_id text)
  RETURNS TABLE (workspace_id text, principal_id text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
  #variable_conflict use_column
  DECLARE
    inv        invite%ROWTYPE;
    acct_name  text;
    new_id     text := gen_random_uuid()::text;
    log_seq    bigint;
  BEGIN
    SELECT * INTO inv FROM invite i
    WHERE i.token_hash = p_token_hash AND i.used_at IS NULL AND i.expires_at > now()
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'invite not found' USING ERRCODE = '16B01';
    END IF;

    SELECT a.name INTO acct_name FROM account a WHERE a.id = p_account_id
    FOR NO KEY UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'account not found' USING ERRCODE = 'no_data_found';
    END IF;

    IF EXISTS (SELECT 1 FROM principal p
               WHERE p.workspace_id = inv.workspace_id AND p.account_id = p_account_id) THEN
      RAISE EXCEPTION 'already a member' USING ERRCODE = '16B02';
    END IF;

    INSERT INTO principal (workspace_id, id, kind, name, workspace_role, account_id)
    VALUES (inv.workspace_id, new_id, 'user', acct_name, inv.workspace_role, p_account_id);

    UPDATE invite i SET used_at = now()
    WHERE i.workspace_id = inv.workspace_id AND i.id = inv.id;

    UPDATE workspace w SET next_access_seq = w.next_access_seq + 1
    WHERE w.id = inv.workspace_id
    RETURNING w.next_access_seq - 1 INTO log_seq;

    INSERT INTO access_log (workspace_id, seq, actor, action, target, detail)
    VALUES (inv.workspace_id, log_seq, new_id, 'member.join', new_id,
            jsonb_build_object('inviteId', inv.id, 'workspaceRole', inv.workspace_role,
                               'invitedBy', inv.created_by));

    RETURN QUERY SELECT inv.workspace_id, new_id;
  END
  $$
`

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE account
      ADD COLUMN external_login text,
      ADD CONSTRAINT account_external_login_check CHECK (${loginCheck('external_login')}),
      ADD CONSTRAINT account_external_login_key UNIQUE (external_login),
      ALTER COLUMN password_hash DROP NOT NULL,
      ADD CONSTRAINT account_password_or_login_check
        CHECK (password_hash IS NOT NULL OR external_login IS NOT NULL)
  `.execute(db)
  await sql`
    ALTER TABLE invite
      ADD COLUMN external_login text,
      ADD CONSTRAINT invite_external_login_check CHECK (${loginCheck('external_login')})
  `.execute(db)
  // CREATE OR REPLACE keeps the owner, the pinned search_path and the grants (0008).
  await REDEEM_WITH_LOGIN.execute(db)
}

/**
 * Stops while an account has no password, which would be locked out, or a pending invite is
 * bound to a login, which would become an invite anyone with the token could use. The operator
 * sets passwords (`pnpm account:reset-password`) and ends those invites first. Logins on
 * accounts that also have a password are dropped.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  const { rows } = await sql<{ accounts: number; invites: number }>`
    SELECT (SELECT count(*)::int FROM account WHERE password_hash IS NULL) AS accounts,
           (SELECT count(*)::int FROM invite
            WHERE external_login IS NOT NULL AND used_at IS NULL AND expires_at > now()) AS invites
  `.execute(db)
  const { accounts = 0, invites = 0 } = rows[0] ?? {}
  if (accounts > 0 || invites > 0) {
    throw new Error(
      `0018_external_login down: ${String(accounts)} accounts have no password and ` +
        `${String(invites)} pending invites are bound to a login. Set their passwords and end ` +
        'those invites first.',
    )
  }
  await REDEEM_0004.execute(db)
  await sql`
    ALTER TABLE invite DROP COLUMN external_login;
    ALTER TABLE account
      DROP CONSTRAINT account_password_or_login_check,
      ALTER COLUMN password_hash SET NOT NULL,
      DROP COLUMN external_login;
  `.execute(db)
}
