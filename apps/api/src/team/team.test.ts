import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { attributeSchema } from '@16bit/core'
import type { FastifyInstance } from 'fastify'
import type { Kysely } from 'kysely'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BUILD_HUB_ROLES } from '../../../../scripts/build-hub-env.ts'
import { GH_FIELDS as HOST_GH_FIELDS } from '../../../../scripts/team.ts'
import { buildApp } from '../app.ts'
import { resolveAgentKey } from '../auth/agent-key.ts'
import { verifyPassword } from '../auth/password.ts'
import { createDb, migrateToLatest, type Database } from '../db/database.ts'
import { createTestDatabase } from '../db/test-database.ts'
import { DEV_OWNER, DEV_PASSWORD } from '../dev-accounts.ts'
import { deleteItem, patchItem } from '../items.ts'
import { claimAttributesProblem } from '../mcp-claims.ts'
import { toAttribute } from '../mappers.ts'
import {
  applyImport,
  ATTR,
  BUILD_HUB,
  boardTree,
  GH_FIELDS,
  dependsOnNumbers,
  describePlan,
  ensureBuildHub,
  FOLDERS,
  IMPORT_ACTOR,
  parseIssues,
  planImport,
  TEAM_OWNER,
  TEAM_WORKSPACE,
  type GhIssue,
} from './build-hub.ts'
import { devDatabaseProblem, TEAM_DATABASE, teamDatabaseProblem } from './guard.ts'
import { rolePrincipalId, rotateRoleKeys, TEAM_ROLES } from './keys.ts'
import { setTeamOwner } from './owner.ts'

// The team seed, keys and owner (D89 to D91) against a fresh, migrated throwaway database per
// test. The `current_database()` check sits in the entry points only, so the library code is
// tested here on databases with other names, and the entry points are shown to refuse them.

const WS = TEAM_WORKSPACE.id
let db: Kysely<Database>
let appUrl: string
let dbUrl: string
let drop: () => Promise<void>

beforeEach(async () => {
  const test = await createTestDatabase()
  drop = test.drop
  dbUrl = test.url
  appUrl = test.appUrl
  db = createDb(test.url)
  await migrateToLatest(db)
})

afterEach(async () => {
  await db.destroy()
  await drop()
})

const issue = (number: number, over: Partial<GhIssue> = {}): GhIssue => ({
  number,
  title: `Issue ${String(number)}`,
  state: 'OPEN',
  url: `https://github.com/m3di/16bit/issues/${String(number)}`,
  body: '',
  labels: [{ name: 'stage:todo' }, { name: 'role:backend' }],
  milestone: { number: 6, title: 'M5 MCP and agent coordination', dueOn: null },
  ...over,
})

const ISSUES: GhIssue[] = [
  issue(205, { labels: [{ name: 'stage:done' }, { name: 'role:backend' }] }),
  issue(320, {
    title: 'The team stack and the Build hub',
    body: '- **Role:** infra · **Depends on:** #205, M5-01, #207, #999\n- More #12 here',
    labels: [{ name: 'stage:in-progress' }, { name: 'role:infra' }, { name: 'needs-human' }],
  }),
  issue(207, { labels: [{ name: 'role:frontend' }] }),
  issue(11, { state: 'CLOSED' }),
  issue(400, { milestone: null, labels: [] }),
]

const items = () =>
  db
    .selectFrom('item')
    .select(['id', 'folder_id', 'external_key', 'values', 'version'])
    .where('workspace_id', '=', WS)
    .orderBy('seq_id')
    .execute()

async function seed(issues: GhIssue[] = ISSUES) {
  const shape = await ensureBuildHub(db)
  const result = await applyImport(db, await planImport(db, issues))
  return { shape, result }
}

/** As the lead does when a sprint opens: Start is never imported. */
async function openSprint(id: string, start: string) {
  const row = await db
    .selectFrom('item')
    .select('version')
    .where('workspace_id', '=', WS)
    .where('id', '=', id)
    .executeTakeFirstOrThrow()
  await patchItem(db, WS, IMPORT_ACTOR.id, id, {
    version: row.version,
    values: { [ATTR.start]: start },
  })
}

/** The API on its own role (row-level security), as an agent key sees it. */
async function asKey(
  secret: string,
  fn: (get: (url: string) => Promise<{ status: number; body: string }>) => Promise<void>,
) {
  const appDb = createDb(appUrl)
  const app: FastifyInstance = buildApp({ db: appDb })
  try {
    await fn(async (url) => {
      const res = await app.inject({
        method: 'GET',
        url: `/v1/workspaces/${WS}${url}`,
        headers: { authorization: `Bearer ${secret}` },
      })
      return { status: res.statusCode, body: res.body }
    })
  } finally {
    await app.close()
    await appDb.destroy()
  }
}

describe('parsing issues', () => {
  it('reads the fields and roles the host script asks gh for and writes keys of', () => {
    expect(HOST_GH_FIELDS).toBe(GH_FIELDS)
    expect(BUILD_HUB_ROLES).toEqual(TEAM_ROLES)
  })

  it('reads gh output and refuses a list with a bad field or a repeated issue', () => {
    expect(parseIssues(JSON.stringify(ISSUES))).toHaveLength(5)
    expect(() => parseIssues('{')).toThrow('not JSON')
    expect(() => parseIssues(JSON.stringify([{ ...issue(1), url: 'nope' }]))).toThrow('[0.url]')
    expect(() => parseIssues(JSON.stringify([issue(1), issue(1)]))).toThrow('#1 twice')
  })

  it('finds the issue numbers on "Depends on" lines only, without the issue itself', () => {
    expect(dependsOnNumbers(ISSUES[1] as GhIssue)).toEqual([205, 207, 999])
    expect(dependsOnNumbers(issue(5, { body: 'Depends on: #5, #3\nSee #4' }))).toEqual([3])
  })
})

describe('the Build hub', () => {
  it('has Tasks, Sprints and a views-only Board it opens on, with the D91 claim attributes', async () => {
    const { shape } = await seed()
    expect(shape).toEqual({ hubDeleted: false, hubCreated: true, viewStored: true })
    const folders = await db
      .selectFrom('folder')
      .select(['id', 'name', 'views_only', 'opens_on_folder_id'])
      .where('workspace_id', '=', WS)
      .orderBy('id')
      .execute()
    expect(folders.map((f) => [f.id, f.name, f.views_only])).toEqual([
      [BUILD_HUB.id, 'Build', false],
      [FOLDERS.board, 'Board', true],
      [FOLDERS.sprints, 'Sprints', false],
      [FOLDERS.tasks, 'Tasks', false],
    ])
    expect(folders.find((f) => f.id === BUILD_HUB.id)?.opens_on_folder_id).toBe(FOLDERS.board)

    const attributes = (
      await db.selectFrom('attribute').selectAll().where('workspace_id', '=', WS).execute()
    ).map((row) => attributeSchema.parse(toAttribute(row)))
    expect(claimAttributesProblem(attributes, ATTR.claimedBy, ATTR.claimedAt)).toBeNull()

    const view = await db
      .selectFrom('view')
      .select(['folder_id', 'updated_by'])
      .where('workspace_id', '=', WS)
      .execute()
    expect(view).toEqual([{ folder_id: FOLDERS.board, updated_by: TEAM_OWNER.id }])
    // No dev owner in the team workspace (D89).
    const principals = await db
      .selectFrom('principal')
      .select('id')
      .where('workspace_id', '=', WS)
      .orderBy('id')
      .execute()
    expect(principals.map((p) => p.id)).toEqual([IMPORT_ACTOR.id, TEAM_OWNER.id])
    expect(principals.map((p) => p.id)).not.toContain(DEV_OWNER.id)
  })

  it('imports open issues keyed by number, with their sprint, labels and dependencies', async () => {
    const { result } = await seed()
    expect(result).toMatchObject({ created: 5, updated: 0, dependsOn: 1, failed: [] })
    const rows = await items()
    // The sprint first, then tasks in issue order; the closed issue is left out.
    expect(rows.map((r) => [r.id, r.folder_id, r.external_key])).toEqual([
      ['sprint-6', FOLDERS.sprints, 'milestone-6'],
      ['issue-205', FOLDERS.tasks, '205'],
      ['issue-207', FOLDERS.tasks, '207'],
      ['issue-320', FOLDERS.tasks, '320'],
      ['issue-400', FOLDERS.tasks, '400'],
    ])
    // No Start: the lead sets it when the sprint opens.
    expect(rows[0]?.values).toEqual({ [ATTR.title]: 'M5 MCP and agent coordination' })
    expect(rows.find((r) => r.id === 'issue-320')?.values).toEqual({
      [ATTR.title]: 'The team stack and the Build hub',
      [ATTR.issue]: 'https://github.com/m3di/16bit/issues/320',
      [ATTR.stage]: 'in-progress',
      [ATTR.role]: 'infra',
      [ATTR.sprint]: ['sprint-6'],
      [ATTR.needsMaintainer]: true,
      // #999 is not imported and M5-01 is not an issue number.
      [ATTR.dependsOn]: ['issue-205', 'issue-207'],
    })
    expect(rows.find((r) => r.id === 'issue-207')?.values[ATTR.stage]).toBe('todo')
    expect(rows.find((r) => r.id === 'issue-400')?.values).not.toHaveProperty(ATTR.sprint)
    const causes = await db
      .selectFrom('revision')
      .select(['actor', 'cause'])
      .where('workspace_id', '=', WS)
      .execute()
    expect(new Set(causes.map((c) => c.actor))).toEqual(new Set([IMPORT_ACTOR.id]))
    expect(causes.every((c) => c.cause !== null)).toBe(true)
  })

  it('is idempotent: a second run writes nothing', async () => {
    await seed()
    const before = await items()
    const revisions = await db.selectFrom('revision').select('seq').execute()
    const { shape, result } = await seed()
    expect(shape).toEqual({ hubDeleted: false, hubCreated: false, viewStored: false })
    expect(result).toMatchObject({ created: 0, updated: 0, unchanged: 5, dependsOn: 0 })
    expect(await items()).toEqual(before)
    expect(await db.selectFrom('revision').select('seq').execute()).toHaveLength(revisions.length)
  })

  it('upserts: after create, GitHub updates only Title and Issue; the hub owns the rest', async () => {
    await seed()
    const rows = await items()
    // In the hub, an agent moves the stage and clears the role, the sprint and the flag of #207,
    // and the dependencies of #320.
    await patchItem(db, WS, IMPORT_ACTOR.id, 'issue-207', {
      version: rows.find((r) => r.id === 'issue-207')?.version ?? 0,
      values: { [ATTR.stage]: 'in-review', [ATTR.role]: null, [ATTR.sprint]: null },
    })
    await patchItem(db, WS, IMPORT_ACTOR.id, 'issue-320', {
      version: rows.find((r) => r.id === 'issue-320')?.version ?? 0,
      values: { [ATTR.dependsOn]: null, [ATTR.needsMaintainer]: false },
    })
    const changed = ISSUES.map((i) =>
      i.number === 207
        ? {
            ...i,
            title: 'Renamed on GitHub',
            url: 'https://github.com/m3di/16bit/issues/207#moved',
            labels: [{ name: 'stage:done' }, { name: 'role:qa' }, { name: 'needs-human' }],
          }
        : i,
    )
    const plan = await planImport(db, changed)
    expect(describePlan(plan)).toContain('change 207: #207 Renamed on GitHub (Title, Issue)')
    expect(plan.dependsOn).toEqual([])
    const { result } = await seed(changed)
    expect(result).toMatchObject({ created: 0, updated: 1, unchanged: 4, dependsOn: 0 })
    const after = await items()
    expect(after.find((r) => r.id === 'issue-207')?.values).toEqual({
      [ATTR.title]: 'Renamed on GitHub',
      [ATTR.issue]: 'https://github.com/m3di/16bit/issues/207#moved',
      [ATTR.stage]: 'in-review',
      [ATTR.needsMaintainer]: false,
    })
    // Emptied in the hub stays empty, whatever the labels and the body say.
    expect(after.find((r) => r.id === 'issue-320')?.values).not.toHaveProperty(ATTR.dependsOn)
    expect(after.find((r) => r.id === 'issue-320')?.values[ATTR.needsMaintainer]).toBe(false)
  })

  it('finds an item by its key wherever it came from, and keeps a deleted one deleted', async () => {
    await seed()
    const gone = (await items()).find((r) => r.id === 'issue-205')
    await deleteItem(db, WS, IMPORT_ACTOR.id, 'issue-205', gone?.version ?? 0)
    const { result } = await seed()
    expect(result).toMatchObject({ created: 0, deleted: 1, unchanged: 4 })
    expect((await items()).map((r) => r.id)).not.toContain('issue-205')
  })

  it('dry run: lists what it would create and change, and writes nothing', async () => {
    const plan = await planImport(db, ISSUES)
    expect(plan.hub).toBe('missing')
    const lines = describePlan(plan)
    expect(lines[0]).toMatch(/^create the Build hub/)
    expect(lines).toContain('create 320: #320 The team stack and the Build hub')
    expect(lines).toContain('set Depends on of 320: 2 tasks')
    expect(lines.at(-1)).toBe('5 to create, 0 to change, 0 unchanged, 0 deleted in the hub')
    expect(await db.selectFrom('workspace').select('id').execute()).toEqual([])
    expect(await db.selectFrom('revision').select('seq').execute()).toEqual([])
  })

  /** The Board's view data, read with the lead's key. */
  async function board(): Promise<Record<string, { status: string }>> {
    const secret = (await rotateRoleKeys(db, ['lead'])).get('lead') ?? ''
    let blocks: Record<string, { status: string }> = {}
    await asKey(secret, async (get) => {
      const view = await get(`/folders/${FOLDERS.board}/view`)
      expect(view.status, view.body).toBe(200)
      const { version } = JSON.parse(view.body) as { version: number }
      const res = await get(`/folders/${FOLDERS.board}/view/data?version=${String(version)}`)
      expect(res.status, res.body).toBe(200)
      blocks = (JSON.parse(res.body) as { blocks: typeof blocks }).blocks
    })
    return blocks
  }

  it('serves the Board to a role key: the current sprint, its tasks and what needs the maintainer', async () => {
    await seed()
    await openSprint('sprint-6', '2026-01-05')
    const blocks = await board()
    expect(Object.values(blocks).map((b) => b.status)).toEqual(
      Object.values(blocks).map(() => 'ok'),
    )
    expect(JSON.stringify(blocks['sprint'])).toContain('sprint-6')
    expect(JSON.stringify(blocks['needs-maintainer-list'])).toContain('issue-320')
    expect(JSON.stringify(blocks['sprint-board'])).toContain('issue-207')
    expect(JSON.stringify(blocks['sprint-board'])).not.toContain('issue-400')
    expect(boardTree().root.config.title).toBe('Board')
  })

  it('keeps the current sprint when a newer milestone is imported', async () => {
    await seed()
    await openSprint('sprint-6', '2026-01-05')
    // M6's first issue is filed during M5, and the seed runs again.
    const next = issue(500, {
      milestone: { number: 7, title: 'M6 Comments', dueOn: null },
      labels: [{ name: 'role:frontend' }],
    })
    const { result } = await seed([...ISSUES, next])
    expect(result).toMatchObject({ created: 2, failed: [] })
    expect((await items()).find((r) => r.id === 'sprint-7')?.values).toEqual({
      [ATTR.title]: 'M6 Comments',
    })
    const blocks = await board()
    expect(JSON.stringify(blocks['sprint'])).toContain('sprint-6')
    expect(JSON.stringify(blocks['sprint'])).not.toContain('sprint-7')
    expect(JSON.stringify(blocks['sprint-board'])).not.toContain('issue-500')
  })
})

describe('role keys', () => {
  it('needs the hub first', async () => {
    await expect(rotateRoleKeys(db)).rejects.toThrow('team:seed')
  })

  it('gives each role one editor key, and a rotation stops the old key at once', async () => {
    await seed()
    const first = await rotateRoleKeys(db)
    expect([...first.keys()]).toEqual([...TEAM_ROLES])
    const grants = await db
      .selectFrom('hub_grant')
      .select(['principal_id', 'hub_id', 'hub_role'])
      .where('workspace_id', '=', WS)
      .where('principal_id', 'like', 'agent-%')
      .execute()
    expect(grants).toHaveLength(TEAM_ROLES.length)
    expect(new Set(grants.map((g) => `${g.hub_id}:${g.hub_role}`))).toEqual(
      new Set([`${BUILD_HUB.id}:editor`]),
    )

    const appDb = createDb(appUrl)
    try {
      const old = first.get('backend') ?? ''
      expect((await resolveAgentKey(appDb, old))?.principalId).toBe(rolePrincipalId('backend'))
      const second = await rotateRoleKeys(db, ['backend'])
      const fresh = second.get('backend') ?? ''
      expect(fresh).not.toBe(old)
      expect(await resolveAgentKey(appDb, old)).toBeNull()
      expect((await resolveAgentKey(appDb, fresh))?.principalId).toBe(rolePrincipalId('backend'))
      // The other roles keep theirs, and the principal (the history's actor) stays the same.
      expect(await resolveAgentKey(appDb, first.get('qa') ?? '')).not.toBeNull()
    } finally {
      await appDb.destroy()
    }
    await asKey(first.get('backend') ?? '', async (get) => {
      expect((await get(`/hubs/${BUILD_HUB.id}`)).status).toBe(401)
    })
    const log = await db
      .selectFrom('access_log')
      .select(['action', 'target'])
      .where('workspace_id', '=', WS)
      .where('target', '=', rolePrincipalId('backend'))
      .orderBy('seq')
      .execute()
    expect(log.map((l) => l.action)).toEqual([
      'grant.set',
      'key.create',
      'key.revoke',
      'key.create',
    ])
  })
})

describe('the owner', () => {
  it('creates the maintainer account once, owner of the team workspace', async () => {
    const result = await setTeamOwner(db, {
      email: 'Maintainer@Example.test',
      password: 'a long enough password',
      name: 'M',
    })
    expect(result).toEqual({ status: 'created', email: 'maintainer@example.test' })
    const row = await db
      .selectFrom('principal as p')
      .innerJoin('account as a', 'a.id', 'p.account_id')
      .select(['p.workspace_role', 'a.email', 'a.password_hash'])
      .where('p.workspace_id', '=', WS)
      .where('p.id', '=', TEAM_OWNER.id)
      .executeTakeFirstOrThrow()
    expect(row.workspace_role).toBe('owner')
    expect(await verifyPassword('a long enough password', row.password_hash ?? '')).toBe(true)

    expect(
      await setTeamOwner(db, { email: 'maintainer@example.test', password: 'another password!' }),
    ).toEqual({ status: 'exists', email: 'maintainer@example.test' })
    await expect(
      setTeamOwner(db, { email: 'someone@example.test', password: 'another password!' }),
    ).rejects.toThrow('already has an owner account')
    // Nothing was changed by the refused runs.
    const again = await db.selectFrom('account').select('password_hash').executeTakeFirstOrThrow()
    expect(again.password_hash).toBe(row.password_hash)
  })

  it('refuses the published development password and a short one', async () => {
    await expect(
      setTeamOwner(db, { email: 'm@example.test', password: DEV_PASSWORD }),
    ).rejects.toThrow('development password')
    await expect(setTeamOwner(db, { email: 'm@example.test', password: 'short' })).rejects.toThrow(
      'characters',
    )
    expect(await db.selectFrom('account').select('id').execute()).toEqual([])
  })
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
  // the default 5 s timeout there (BLD-54). One process per test stays far inside it.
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
    const dir = await mkdtemp(join(tmpdir(), 'team-guard-'))
    const issues = join(dir, 'issues.json')
    await writeFile(issues, JSON.stringify(ISSUES))
    try {
      const failed = await promisify(execFile)(process.execPath, [join(src, file), ...args], {
        env: {
          PATH: process.env['PATH'],
          MIGRATION_DATABASE_URL: dbUrl,
          TEAM_ISSUES_FILE: issues,
        },
      }).then(
        () => null,
        (error: unknown) => error as { code?: number; stderr?: string },
      )
      expect(failed?.code).toBe(1)
      expect(failed?.stderr).toMatch(/refusing to run on database "test_/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
    expect(await db.selectFrom('workspace').select('id').execute()).toEqual([])
  })
})
