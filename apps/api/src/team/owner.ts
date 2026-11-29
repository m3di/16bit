import { randomUUID } from 'node:crypto'
import {
  emailSchema,
  newPasswordSchema,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
} from '@16bit/core'
import type { Kysely } from 'kysely'
import { hashPassword } from '../auth/password.ts'
import type { Database } from '../db/database.ts'
import { DEV_PASSWORD, DEV_PASSWORD_REFUSED } from '../dev-accounts.ts'
import { ensureTeamWorkspace, TEAM_OWNER, TEAM_WORKSPACE } from './build-hub.ts'

// `pnpm team:owner <email>` (D89): the maintainer's account in the team database, linked to the
// `maintainer` principal, owner of the `team` workspace. The password comes from the prompt on
// the host, on stdin, never from argv or the environment. It runs once: an owner that already
// has an account, or an email some account already uses, is left alone (reset a password with
// `account:reset-password` in the team migrate container instead). The seeds' published
// development password is always refused here, and `DEV_OWNER` is never created.

export type OwnerResult = { status: 'created'; email: string } | { status: 'exists'; email: string }

export async function setTeamOwner(
  db: Kysely<Database>,
  input: { email: string; password: string; name?: string | undefined },
): Promise<OwnerResult> {
  const email = emailSchema.safeParse(input.email)
  if (!email.success) throw new Error('not a valid email address')
  if (!newPasswordSchema.safeParse(input.password).success) {
    throw new Error(
      `the password must be ${String(PASSWORD_MIN_LENGTH)} to ${String(PASSWORD_MAX_LENGTH)} characters`,
    )
  }
  if (input.password === DEV_PASSWORD) throw new Error(DEV_PASSWORD_REFUSED)
  const name = input.name?.trim() || TEAM_OWNER.name
  await ensureTeamWorkspace(db)
  const passwordHash = await hashPassword(input.password)

  return db.transaction().execute(async (trx) => {
    const owner = await trx
      .selectFrom('principal as p')
      .leftJoin('account as a', 'a.id', 'p.account_id')
      .select(['p.account_id', 'p.removed_at', 'a.email'])
      .where('p.workspace_id', '=', TEAM_WORKSPACE.id)
      .where('p.id', '=', TEAM_OWNER.id)
      .forUpdate('p')
      .executeTakeFirstOrThrow()
    if (owner.removed_at !== null)
      throw new Error(`${TEAM_OWNER.id} was removed from the workspace`)
    if (owner.account_id !== null) {
      if (owner.email === email.data) return { status: 'exists', email: email.data }
      throw new Error(`the team workspace already has an owner account (${owner.email ?? '?'})`)
    }
    const taken = await trx
      .selectFrom('account')
      .select('id')
      .where('email', '=', email.data)
      .executeTakeFirst()
    if (taken) throw new Error(`an account with email ${email.data} exists already; not changed`)

    const accountId = randomUUID()
    await trx
      .insertInto('account')
      .values({ id: accountId, email: email.data, name, password_hash: passwordHash })
      .execute()
    await trx
      .updateTable('principal')
      .set({ account_id: accountId, name })
      .where('workspace_id', '=', TEAM_WORKSPACE.id)
      .where('id', '=', TEAM_OWNER.id)
      .execute()
    return { status: 'created', email: email.data }
  })
}
