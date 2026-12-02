import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { Kysely } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, migrateToLatest, type Database } from '../db/database.ts'
import { createTestDatabase } from '../db/test-database.ts'
import type { GhIssue } from './build-hub.ts'
import { devDatabaseProblem, TEAM_DATABASE, teamDatabaseProblem } from './guard.ts'

// The team entry points (`src/team-*.ts`, D89) refuse any database but sixteenbit_team before
// they write anything. One migrated throwaway database serves every case: a case whose entry
// point wrote something fails at its own "no workspace" check.

let db: Kysely<Database>
let dbUrl: string
let drop: () => Promise<void>
let dir: string
let issuesFile: string

const ISSUES: GhIssue[] = [
  {
    number: 320,
    title: 'The team stack and the Build hub',
    state: 'OPEN',
    url: 'https://github.com/m3di/16bit/issues/320',
    body: '',
    labels: [{ name: 'stage:todo' }, { name: 'role:infra' }],
    milestone: { number: 6, title: 'M5 MCP and agent coordination', dueOn: null },
  },
]

beforeAll(async () => {
  const test = await createTestDatabase()
  drop = test.drop
  dbUrl = test.url
  db = createDb(test.url)
  await migrateToLatest(db)
  dir = await mkdtemp(join(tmpdir(), 'team-guard-'))
  issuesFile = join(dir, 'issues.json')
  await writeFile(issuesFile, JSON.stringify(ISSUES))
})

afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
  await db.destroy()
  await drop()
})

describe('database guards', () => {
  it('team scripts run only on sixteenbit_team, dev seeds never do', () => {
    expect(teamDatabaseProblem(TEAM_DATABASE)).toBeNull()
    expect(teamDatabaseProblem('sixteenbit')).toMatch(/refusing to run on database "sixteenbit"/)
    expect(devDatabaseProblem('sixteenbit')).toBeNull()
    expect(devDatabaseProblem(TEAM_DATABASE)).toMatch(/refusing to run on sixteenbit_team/)
  })

  // One test per entry point: each starts its own `node`, which loads and type-strips the entry's
  // imports and connects before the guard answers. About 130 ms on an idle machine but up to
  // 0.8 s on a CI runner shared with the other test workers, so all seven in one test ran past
  // the default 5 s timeout there (BLD-54). One process per test stays far inside it. Running
  // them at once would only add to that contention.
  it.each([
    'team-seed.ts',
    'team-seed.ts --dry-run',
    'team-keys.ts',
    'team-owner.ts m@example.test',
    'team-db.ts backup',
    'team-db.ts restore',
    'team-db.ts workspace-name',
  ])('node src/%s refuses another database and writes nothing', async (command) => {
    const [file = '', ...args] = command.split(' ')
    const src = fileURLToPath(new URL('..', import.meta.url))
    const failed = await promisify(execFile)(process.execPath, [join(src, file), ...args], {
      env: {
        PATH: process.env['PATH'],
        MIGRATION_DATABASE_URL: dbUrl,
        TEAM_ISSUES_FILE: issuesFile,
      },
    }).then(
      () => null,
      (error: unknown) => error as { code?: number; stderr?: string },
    )
    expect(failed?.code).toBe(1)
    expect(failed?.stderr).toMatch(/refusing to run on database "test_/)
    expect(await db.selectFrom('workspace').select('id').execute()).toEqual([])
  })
})
