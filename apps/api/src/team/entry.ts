import type { Kysely } from 'kysely'
import { createDb, type Database } from '../db/database.ts'
import { assertTeamDatabase } from './guard.ts'

/**
 * Runs a team entry point (`src/team-*.ts`): connects as the owner of the tables with the team
 * `migrate` container's MIGRATION_DATABASE_URL, refuses any database but the team one before
 * anything else, then runs `main`. Errors go to stderr as `<name>: <message>` with exit code 1.
 * `close` ends the connection early, for a restore that drops the database it is connected to.
 */
export async function runTeamEntry(
  name: string,
  main: (db: Kysely<Database>, url: string, close: () => Promise<void>) => Promise<void>,
): Promise<void> {
  const url = process.env['MIGRATION_DATABASE_URL']
  if (!url) {
    console.error(
      `${name}: MIGRATION_DATABASE_URL is not set; run it in the team migrate container`,
    )
    process.exitCode = 1
    return
  }
  const db = createDb(url)
  let closed: Promise<void> | undefined
  const close = () => (closed ??= db.destroy())
  try {
    await assertTeamDatabase(db)
    await main(db, url, close)
  } catch (error) {
    console.error(`${name}: ${(error as Error).message}`)
    process.exitCode = 1
  } finally {
    await close()
  }
}
