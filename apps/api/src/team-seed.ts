// Entry point for `pnpm team:seed` (D89, D90), run in the team `migrate` container: builds the
// Build hub in the `team` workspace and imports the open issues `team:seed` fetched on the host
// into `backups/issues/issues.json`, mounted read-only at /issues. `--dry-run` prints what it
// would create and change and writes nothing. Refuses any database but sixteenbit_team.
import { readFile } from 'node:fs/promises'
import {
  applyImport,
  BUILD_HUB,
  describePlan,
  ensureBuildHub,
  HUB_DELETED_MESSAGE,
  parseIssues,
  planImport,
} from './team/build-hub.ts'
import { runTeamEntry } from './team/entry.ts'

const ISSUES_FILE = process.env['TEAM_ISSUES_FILE'] ?? '/issues/issues.json'
const dryRun = process.argv.includes('--dry-run')

await runTeamEntry('team:seed', async (db) => {
  const issues = parseIssues(await readFile(ISSUES_FILE, 'utf8'))
  if (dryRun) {
    console.log(`team:seed: dry run, nothing is written. ${String(issues.length)} issues read.`)
    for (const line of describePlan(await planImport(db, issues))) console.log(`  ${line}`)
    return
  }
  const shape = await ensureBuildHub(db)
  if (shape.hubDeleted) {
    console.log(`team:seed: ${HUB_DELETED_MESSAGE}`)
    return
  }
  if (shape.hubCreated) console.log(`team:seed: created the ${BUILD_HUB.name} hub`)
  if (shape.viewStored) console.log('team:seed: stored the Board view')
  const plan = await planImport(db, issues)
  const r = await applyImport(db, plan)
  console.log(
    `team:seed: ${String(issues.length)} issues read; ${String(r.created)} created, ` +
      `${String(r.updated)} changed, ${String(r.unchanged)} unchanged, ` +
      `${String(r.deleted)} deleted in the hub, Depends on set on ${String(r.dependsOn)}, ` +
      `${String(r.failed.length)} failed`,
  )
  if (r.failed.length > 0) {
    for (const f of r.failed) console.error(`  ${f.key} ${f.code}: ${f.message}`)
    process.exitCode = 1
  }
})
