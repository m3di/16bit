// Entry point for `pnpm team:owner <email> [--name <name>]` (D89), run in the team `migrate`
// container: creates the maintainer's account and makes it the owner of the `team` workspace.
// The password is read from stdin (the host prompts for it), never from argv or the environment.
// Refuses any database but sixteenbit_team.
import { text } from 'node:stream/consumers'
import { runTeamEntry } from './team/entry.ts'
import { setTeamOwner } from './team/owner.ts'

const args = process.argv.slice(2).filter((a) => a !== '--')
const nameAt = args.indexOf('--name')
const name = nameAt >= 0 ? args[nameAt + 1] : undefined
const email = args.find((a, i) => !a.startsWith('--') && (nameAt < 0 || i !== nameAt + 1))

await runTeamEntry('team:owner', async (db) => {
  if (!email) throw new Error('usage: pnpm team:owner <email> [--name <name>]')
  const password = (await text(process.stdin)).replace(/\r?\n$/, '')
  const result = await setTeamOwner(db, { email, password, name })
  console.log(
    result.status === 'created'
      ? `team:owner: ${result.email} owns the team workspace; sign in on http://127.0.0.1:8090`
      : `team:owner: ${result.email} owns the team workspace already; nothing changed`,
  )
})
