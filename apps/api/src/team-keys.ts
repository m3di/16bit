// Entry point for `pnpm build-hub:keys` (D91), run in the team `migrate` container: creates or
// rotates the per-role agent keys on the Build hub and prints `{"<role>": "<secret>"}` on stdout,
// which `scripts/team.ts` writes to the gitignored `.env.build-hub`. With role names as
// arguments, only those. Refuses any database but sixteenbit_team.
import { runTeamEntry } from './team/entry.ts'
import { isTeamRole, rotateRoleKeys, TEAM_ROLES } from './team/keys.ts'

const args = process.argv.slice(2).filter((a) => a !== '--')
await runTeamEntry('build-hub:keys', async (db) => {
  const unknown = args.filter((a) => !isTeamRole(a))
  if (unknown.length > 0) {
    throw new Error(`unknown role ${unknown.join(', ')}; roles are ${TEAM_ROLES.join(', ')}`)
  }
  const roles = args.length > 0 ? args.filter(isTeamRole) : TEAM_ROLES
  const secrets = await rotateRoleKeys(db, roles)
  process.stdout.write(`${JSON.stringify(Object.fromEntries(secrets))}\n`)
})
