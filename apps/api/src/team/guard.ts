import { sql, type Kysely } from 'kysely'
import type { Database } from '../db/database.ts'

// The team stack's database (D89) is named `sixteenbit_team`, a name only `compose.team.yaml`
// uses. Every team entry point (`src/team-*.ts`) refuses any other database, and the dev seeds
// refuse this one, so team data and dev data can't end up in each other's database. The checks
// sit in the entry points only: the library code takes any database, so tests seed throwaway ones.

export const TEAM_DATABASE = 'sixteenbit_team'

export async function currentDatabase(db: Kysely<Database>): Promise<string> {
  const { rows } = await sql<{ name: string }>`SELECT current_database() AS name`.execute(db)
  const name = rows[0]?.name
  if (name === undefined) throw new Error('current_database() returned no row')
  return name
}

/** Why a team script must not run on `name`, or null when it may. */
export function teamDatabaseProblem(name: string): string | null {
  return name === TEAM_DATABASE
    ? null
    : `refusing to run on database "${name}": team scripts run only on ${TEAM_DATABASE}, ` +
        'inside the team stack (`docker compose -p 16bit-team run --rm migrate ...`, see README)'
}

/** Why a dev script must not run on `name`, or null when it may. */
export function devDatabaseProblem(name: string): string | null {
  return name === TEAM_DATABASE
    ? `refusing to run on ${TEAM_DATABASE}, the team's working hub (D89). Dev seeds never write it.`
    : null
}

/** Throws unless `db` is the team database. For the team entry points. */
export async function assertTeamDatabase(db: Kysely<Database>): Promise<void> {
  const problem = teamDatabaseProblem(await currentDatabase(db))
  if (problem) throw new Error(problem)
}

/** Throws if `db` is the team database. For the dev seeds. */
export async function assertNotTeamDatabase(db: Kysely<Database>): Promise<void> {
  const problem = devDatabaseProblem(await currentDatabase(db))
  if (problem) throw new Error(problem)
}
