// Entry point for the team stack's backup and restore (D89), run by `pnpm team:backup` and
// `pnpm team:restore` in the team `migrate` container, never on the host:
//   node src/team-db.ts backup           the whole team database, `pg_dump -Fc`, to stdout
//   node src/team-db.ts restore          replaces the team database with the dump on stdin
//   node src/team-db.ts workspace-name   the name `team:restore` asks to be typed
// Each refuses any database but sixteenbit_team. Messages go to stderr, so stdout is the dump.
import { TEAM_WORKSPACE } from './team/build-hub.ts'
import { runTeamEntry } from './team/entry.ts'
import { dumpToStdout, restoreFromStdin } from './team/pg-tools.ts'

const command = process.argv[2]
await runTeamEntry(`team-db ${command ?? ''}`.trim(), async (db, url, close) => {
  switch (command) {
    case 'backup':
      await dumpToStdout(url)
      return
    case 'restore':
      // Checked above; the restore drops this database, so this connection goes first.
      await close()
      await restoreFromStdin(url)
      console.error('team-db restore: restored')
      return
    case 'workspace-name': {
      const row = await db
        .selectFrom('workspace')
        .select('name')
        .where('id', '=', TEAM_WORKSPACE.id)
        .executeTakeFirst()
      console.log(row?.name ?? TEAM_WORKSPACE.name)
      return
    }
    default:
      throw new Error('usage: node src/team-db.ts backup | restore | workspace-name')
  }
})
