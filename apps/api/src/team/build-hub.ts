import type { BlockInput, Filter, ItemValues, PaletteColor, SelectOption } from '@16bit/core'
import type { Kysely } from 'kysely'
import { z } from 'zod'
import { ensureHubAdmin, seedHubGrant } from '../access-log.ts'
import type { Database } from '../db/database.ts'
import { HttpError } from '../http.ts'
import { createItem, patchItem } from '../items.ts'
import { storeView } from '../project-seed.ts'
import { seedHubTitle } from '../seed-hub-title.ts'
import { tombstoned } from '../seed-tombstones.ts'

// `pnpm team:seed` (D89, D90): the team's working hub, "Build", in the `team` workspace of the
// team stack. Its shape respects D4, D47 and D78:
//
// - Tasks: every task, for good. Title, Sprint, Role, Stage, Depends on, Owner, Reviewer, the
//   claim (D91: "Claimed by" and "Claimed at", a date with time fresh for 2 hours), PR, Needs
//   maintainer and Issue (the GitHub URL).
// - Sprints: one item per sprint (a GitHub milestone), with Start and End. A sprint is imported
//   with Start empty; the lead sets Start when it opens and End when it closes.
// - Board: views-only. Its root view finds the current sprint by a first-match rule (D79) and
//   shows its tasks by stage, what needs the maintainer, and the claims. The hub opens on it.
//
// The importer reads open GitHub issues (fetched on the host into `backups/issues/`) and keys
// each item by its issue number (D64); a sprint is keyed `milestone-<number>`. A re-run upserts:
// - GitHub owns Title and Issue, which a re-run brings up to date.
// - The hub owns everything else (stage, role, sprint, flags, Depends on): GitHub sets them only
//   when the item is created (D90: `stage:*`, `role:*` and milestones stop being kept on
//   GitHub), and a re-run never writes them, even where the hub has emptied them.
// - Items get fixed IDs (`issue-<n>`, `sprint-<n>`). An item deleted in the hub stays deleted,
//   since an ID is never reused.
// A dry run (`--dry-run`) plans the same writes and prints them, writing nothing.

export const TEAM_WORKSPACE = { id: 'team', name: '16bit.info team' } as const
/** The maintainer's principal (D89). `pnpm team:owner <email>` links an account to it. */
export const TEAM_OWNER = { id: 'maintainer', name: 'Maintainer' } as const
export const BUILD_HUB = {
  id: 'build',
  name: 'Build',
  color: 'indigo' as PaletteColor,
  idPrefix: 'BLD',
} as const
/** The importer writes as this agent, so its changes are told apart in the history (D9). */
export const IMPORT_ACTOR = { id: 'github-import', name: 'GitHub import' } as const

export const FOLDERS = {
  tasks: 'build-tasks',
  sprints: 'build-sprints',
  board: 'build-board',
} as const

/** Attribute IDs, also the keys of `item.values`. */
export const ATTR = {
  title: 'build-title',
  sprint: 'build-sprint',
  role: 'build-role',
  stage: 'build-stage',
  dependsOn: 'build-depends-on',
  owner: 'build-owner',
  reviewer: 'build-reviewer',
  claimedBy: 'build-claimed-by',
  claimedAt: 'build-claimed-at',
  pr: 'build-pr',
  needsMaintainer: 'build-needs-maintainer',
  issue: 'build-issue',
  start: 'build-start',
  end: 'build-end',
} as const

/** How long a claim lasts (D91): "Claimed at" is stale after this. */
export const CLAIM_FRESH_FOR = 'PT2H'

/** Stages and roles from docs/WORKFLOW.md. An issue's `stage:<id>` and `role:<id>` map to these. */
export const STAGE_OPTIONS: SelectOption[] = [
  { id: 'todo', label: 'To do', color: 'grey' },
  { id: 'in-progress', label: 'In progress', color: 'blue' },
  { id: 'in-review', label: 'In review', color: 'violet' },
  { id: 'in-qa', label: 'In QA', color: 'amber' },
  { id: 'done', label: 'Done', color: 'green' },
]
export const ROLE_OPTIONS: SelectOption[] = [
  { id: 'lead', label: 'Lead', color: 'ink' },
  { id: 'backend', label: 'Backend', color: 'teal' },
  { id: 'frontend', label: 'Frontend', color: 'cyan' },
  { id: 'design-system', label: 'Design system', color: 'pink' },
  { id: 'infra', label: 'Infra', color: 'slate' },
  { id: 'qa', label: 'QA', color: 'orange' },
]

const single = { targetHubId: BUILD_HUB.id, crossHub: false, multiple: false }
const ATTRIBUTES = [
  { id: ATTR.title, name: 'Title', type: 'text', config: {} },
  { id: ATTR.sprint, name: 'Sprint', type: 'relation', config: single },
  { id: ATTR.role, name: 'Role', type: 'select', config: { options: ROLE_OPTIONS } },
  { id: ATTR.stage, name: 'Stage', type: 'select', config: { options: STAGE_OPTIONS } },
  {
    id: ATTR.dependsOn,
    name: 'Depends on',
    type: 'relation',
    config: { ...single, multiple: true },
  },
  { id: ATTR.owner, name: 'Owner', type: 'actor', config: { multiple: false } },
  { id: ATTR.reviewer, name: 'Reviewer', type: 'actor', config: { multiple: false } },
  { id: ATTR.claimedBy, name: 'Claimed by', type: 'actor', config: { multiple: false } },
  {
    id: ATTR.claimedAt,
    name: 'Claimed at',
    type: 'date',
    config: { includeTime: true, freshFor: CLAIM_FRESH_FOR },
  },
  { id: ATTR.pr, name: 'PR', type: 'url', config: {}, indexed: false },
  { id: ATTR.needsMaintainer, name: 'Needs maintainer', type: 'boolean', config: {} },
  { id: ATTR.issue, name: 'Issue', type: 'url', config: {}, indexed: false },
  { id: ATTR.start, name: 'Start', type: 'date', config: { includeTime: false } },
  { id: ATTR.end, name: 'End', type: 'date', config: { includeTime: false } },
].map((a) => ({ indexed: true, ...a }))

/** The attributes each folder shows, in order; the first is required. */
const FOLDER_ATTRIBUTES: Record<string, string[]> = {
  [BUILD_HUB.id]: [ATTR.title],
  [FOLDERS.tasks]: [
    ATTR.title,
    ATTR.stage,
    ATTR.role,
    ATTR.sprint,
    ATTR.owner,
    ATTR.reviewer,
    ATTR.claimedBy,
    ATTR.claimedAt,
    ATTR.dependsOn,
    ATTR.needsMaintainer,
    ATTR.pr,
    ATTR.issue,
  ],
  [FOLDERS.sprints]: [ATTR.title, ATTR.start, ATTR.end],
}

// ----------------------------------------------------------------------------------------
// GitHub issues

/** The fields `team:seed` asks `gh issue list --json` for. Extra fields are ignored. */
export const GH_FIELDS = 'number,title,state,url,labels,milestone,body'

export const ghIssueSchema = z.object({
  number: z.int().min(1),
  title: z.string().min(1),
  state: z.enum(['OPEN', 'CLOSED']),
  url: z.url(),
  body: z.string().default(''),
  labels: z.array(z.object({ name: z.string() })),
  milestone: z
    .object({
      number: z.int().min(1),
      title: z.string().min(1),
      dueOn: z.string().nullish(),
    })
    .nullable(),
})
export type GhIssue = z.infer<typeof ghIssueSchema>

/**
 * Parses the JSON `gh issue list --json` printed. Throws one readable error naming the first
 * bad field, so a gh upgrade or a wrong flag fails the run before anything is written.
 */
export function parseIssues(text: string): GhIssue[] {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    throw new Error('the issues file is not JSON')
  }
  const result = z.array(ghIssueSchema).safeParse(raw)
  if (!result.success) {
    const issue = result.error.issues[0]
    const path = issue?.path.length ? `[${issue.path.join('.')}] ` : ''
    throw new Error(`the issues file is not a list of issues: ${path}${issue?.message ?? ''}`)
  }
  const seen = new Set<number>()
  for (const { number } of result.data) {
    if (seen.has(number)) throw new Error(`the issues file lists issue #${String(number)} twice`)
    seen.add(number)
  }
  return result.data
}

/** The external key of an issue's task (D64): its number. */
export const taskKey = (number: number): string => String(number)
export const taskId = (number: number): string => `issue-${String(number)}`
export const sprintKey = (milestone: number): string => `milestone-${String(milestone)}`
export const sprintId = (milestone: number): string => `sprint-${String(milestone)}`

function labelValue(issue: GhIssue, prefix: string, options: SelectOption[]): string | null {
  for (const { name } of issue.labels) {
    if (!name.startsWith(prefix)) continue
    const id = name.slice(prefix.length)
    if (options.some((o) => o.id === id)) return id
  }
  return null
}

/** Issue numbers on the body's "Depends on:" lines (`**Depends on:** #205, M5-01, #207`). */
export function dependsOnNumbers(issue: GhIssue): number[] {
  const found = new Set<number>()
  for (const line of issue.body.matchAll(/depends on\s*\**\s*:\s*\**\s*([^\n]*)/gi)) {
    for (const ref of (line[1] ?? '').matchAll(/#(\d+)\b/g)) {
      const n = Number(ref[1])
      if (n !== issue.number) found.add(n)
    }
  }
  return [...found].sort((a, b) => a - b)
}

// ----------------------------------------------------------------------------------------
// The Board (D79, D90)

/** The current sprint: the latest started one that has not ended, first by Start, then Title. */
function currentSprintRule() {
  const today = { $now: 'P0D' }
  return {
    by: 'rule' as const,
    folderId: FOLDERS.sprints,
    where: {
      and: [
        { attribute: ATTR.start, op: 'lte' as const, value: today },
        {
          or: [
            { attribute: ATTR.end, op: 'is_empty' as const },
            { attribute: ATTR.end, op: 'gte' as const, value: today },
          ],
        },
      ],
    },
    sort: [
      { attribute: ATTR.start, direction: 'desc' as const },
      { attribute: ATTR.title, direction: 'asc' as const },
    ],
  }
}

export function boardTree() {
  const open: Filter = { attribute: ATTR.stage, op: 'not_in', value: ['done'] }
  const blocks: BlockInput[] = [
    {
      id: 'sprint',
      type: 'fields',
      config: {
        binding: currentSprintRule(),
        fields: [ATTR.title, ATTR.start, ATTR.end],
        layout: 'inline',
      },
    },
    {
      id: 'needs-maintainer',
      type: 'section',
      config: { title: 'Needs the maintainer' },
      children: [
        {
          id: 'needs-maintainer-list',
          type: 'list',
          config: {
            binding: {
              folderId: FOLDERS.tasks,
              where: { and: [{ attribute: ATTR.needsMaintainer, op: 'eq', value: true }, open] },
              limit: 50,
            },
            fields: [{ attribute: ATTR.stage }, { attribute: ATTR.role }, { attribute: ATTR.pr }],
          },
        },
      ],
    },
    {
      id: 'this-sprint',
      type: 'section',
      config: { title: 'This sprint' },
      children: [
        {
          id: 'sprint-board',
          type: 'board',
          config: {
            binding: {
              folderId: FOLDERS.tasks,
              where: { attribute: ATTR.sprint, op: 'in', value: [{ $block: 'sprint' }] },
            },
            column: {
              attribute: ATTR.stage,
              options: STAGE_OPTIONS.map((o) => ({ option: o.id })),
            },
            emptyText: 'Nothing here.',
            fields: [
              { attribute: ATTR.role },
              { attribute: ATTR.owner, emptyText: 'No owner' },
              { attribute: ATTR.claimedBy, emptyText: 'Unclaimed' },
            ],
          },
        },
      ],
    },
    {
      id: 'claims',
      type: 'section',
      config: { title: 'Claims' },
      children: [
        {
          id: 'claims-list',
          type: 'list',
          config: {
            binding: {
              folderId: FOLDERS.tasks,
              where: { attribute: ATTR.claimedBy, op: 'is_not_empty' },
              sort: [{ attribute: ATTR.claimedAt, direction: 'desc' }],
              limit: 50,
            },
            fields: [
              { attribute: ATTR.claimedBy },
              { attribute: ATTR.claimedAt },
              { attribute: ATTR.stage },
            ],
          },
        },
      ],
    },
  ]
  return {
    schemaVersion: 1,
    root: { id: 'page', type: 'page', config: { title: 'Board' }, children: blocks },
  }
}

// ----------------------------------------------------------------------------------------
// The shape

/** The workspace, its owner principal (no account until `team:owner`) and the importer. */
export async function ensureTeamWorkspace(db: Kysely<Database>): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await trx
      .insertInto('workspace')
      .values({ id: TEAM_WORKSPACE.id, name: TEAM_WORKSPACE.name })
      .onConflict((oc) => oc.column('id').doNothing())
      .execute()
    await trx
      .insertInto('principal')
      .values([
        {
          workspace_id: TEAM_WORKSPACE.id,
          id: TEAM_OWNER.id,
          kind: 'user',
          name: TEAM_OWNER.name,
          workspace_role: 'owner',
        },
        {
          workspace_id: TEAM_WORKSPACE.id,
          id: IMPORT_ACTOR.id,
          kind: 'agent',
          name: IMPORT_ACTOR.name,
          workspace_role: 'member',
        },
      ])
      .onConflict((oc) => oc.columns(['workspace_id', 'id']).doNothing())
      .execute()
  })
}

export interface ShapeResult {
  hubDeleted: boolean
  hubCreated: boolean
  viewStored: boolean
}

/**
 * Creates the workspace, the hub, its folders and attributes where missing. Existing rows are
 * kept as they are; a hub or attribute deleted through the API stays deleted, and the Board's
 * view is stored only where the folder has none (as project-seed.ts does).
 */
export async function ensureBuildHub(db: Kysely<Database>): Promise<ShapeResult> {
  const ws = TEAM_WORKSPACE.id
  await ensureTeamWorkspace(db)
  const result: ShapeResult = { hubDeleted: false, hubCreated: false, viewStored: false }
  await db.transaction().execute(async (trx) => {
    if ((await tombstoned(trx, 'deleted_hub', ws, [BUILD_HUB.id])).size > 0) {
      result.hubDeleted = true
      return
    }
    const folder = (id: string, name: string, color: PaletteColor, viewsOnly = false) => ({
      workspace_id: ws,
      id,
      hub_id: BUILD_HUB.id,
      parent_id: id === BUILD_HUB.id ? null : BUILD_HUB.id,
      name,
      color,
      id_prefix: BUILD_HUB.idPrefix,
      views_only: viewsOnly,
    })
    const created = await trx
      .insertInto('folder')
      .values(folder(BUILD_HUB.id, BUILD_HUB.name, BUILD_HUB.color))
      .onConflict((oc) => oc.columns(['workspace_id', 'id']).doNothing())
      .returning('id')
      .execute()
    result.hubCreated = created.length > 0
    await trx
      .insertInto('folder')
      .values([
        folder(FOLDERS.board, 'Board', 'indigo', true),
        folder(FOLDERS.tasks, 'Tasks', 'blue'),
        folder(FOLDERS.sprints, 'Sprints', 'teal'),
      ])
      .onConflict((oc) => oc.columns(['workspace_id', 'id']).doNothing())
      .execute()

    const gone = await tombstoned(
      trx,
      'deleted_attribute',
      ws,
      ATTRIBUTES.map((a) => a.id),
    )
    const kept = ATTRIBUTES.filter((a) => !gone.has(a.id))
    if (kept.length > 0) {
      await trx
        .insertInto('attribute')
        .values(
          kept.map((a) => ({
            workspace_id: ws,
            id: a.id,
            hub_id: BUILD_HUB.id,
            name: a.name,
            type: a.type as 'text',
            config: JSON.stringify(a.config),
            indexed: a.indexed,
          })),
        )
        .onConflict((oc) => oc.columns(['workspace_id', 'id']).doNothing())
        .execute()
    }
    const rows = Object.entries(FOLDER_ATTRIBUTES).flatMap(([folderId, list]) =>
      list
        .filter((id) => !gone.has(id))
        .map((attributeId, position) => ({
          workspace_id: ws,
          hub_id: BUILD_HUB.id,
          folder_id: folderId,
          attribute_id: attributeId,
          position,
          required: attributeId === ATTR.title && folderId !== BUILD_HUB.id,
        })),
    )
    if (rows.length > 0) {
      await trx
        .insertInto('folder_attribute')
        .values(rows)
        .onConflict((oc) => oc.columns(['workspace_id', 'folder_id', 'attribute_id']).doNothing())
        .execute()
    }
    if (!gone.has(ATTR.title)) {
      await seedHubTitle(trx, ws, BUILD_HUB.id, ATTR.title, result.hubCreated)
    }
    // "Opens on" the Board (D76), only on the run that creates the hub: a hub admin may change it.
    if (result.hubCreated) {
      await trx
        .updateTable('folder')
        .set({ opens_on_folder_id: FOLDERS.board })
        .where('workspace_id', '=', ws)
        .where('id', '=', BUILD_HUB.id)
        .execute()
    }
    await ensureHubAdmin(trx, ws, BUILD_HUB.id, TEAM_OWNER.id)
    // The importer writes as an editor of this hub, its one grant (D47): relations are checked
    // against what the writer can see.
    await seedHubGrant(
      trx,
      ws,
      { hubId: BUILD_HUB.id, principalId: IMPORT_ACTOR.id, hubRole: 'editor' },
      TEAM_OWNER.id,
    )
  })
  if (!result.hubDeleted) {
    result.viewStored = await storeView(
      db,
      ws,
      BUILD_HUB.id,
      FOLDERS.board,
      boardTree(),
      TEAM_OWNER.id,
    )
  }
  return result
}

// ----------------------------------------------------------------------------------------
// The import plan

export type PlannedWrite =
  | {
      op: 'create'
      key: string
      id: string
      folderId: string
      label: string
      values: ItemValues
    }
  | { op: 'update'; key: string; id: string; label: string; version: number; values: ItemValues }
  | { op: 'unchanged'; key: string; id: string; label: string }
  /** Its ID was used before and the item is gone: deleted in the hub, and it stays deleted. */
  | { op: 'deleted'; key: string; id: string; label: string }

export interface ImportPlan {
  hub: 'missing' | 'present' | 'deleted'
  /** Sprints first, then tasks in issue order, so BLD numbers follow issue numbers. */
  writes: PlannedWrite[]
  /** "Depends on" for tasks whose value is empty, written once every task exists. */
  dependsOn: { key: string; id: string; label: string; values: string[] }[]
}

interface Current {
  id: string
  folderId: string
  version: number
  values: ItemValues
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
const empty = (v: unknown) => v === null || v === undefined || (Array.isArray(v) && v.length === 0)

/**
 * What a run would write. `owned` values are GitHub's and brought up to date; `onCreate` values
 * are written only when the item is created.
 */
function planOne(
  key: string,
  id: string,
  folderId: string,
  label: string,
  owned: ItemValues,
  onCreate: ItemValues,
  current: Current | undefined,
  used: ReadonlySet<string>,
  gone: ReadonlySet<string>,
): PlannedWrite {
  const keep = (values: ItemValues) =>
    Object.fromEntries(Object.entries(values).filter(([k, v]) => !gone.has(k) && !empty(v)))
  if (!current) {
    if (used.has(id)) return { op: 'deleted', key, id, label }
    return { op: 'create', key, id, folderId, label, values: keep({ ...onCreate, ...owned }) }
  }
  // After that, only GitHub's own values: the rest belongs to the hub, even when emptied there.
  const changes: ItemValues = {}
  for (const [k, v] of Object.entries(owned)) {
    if (!gone.has(k) && !same(current.values[k], v)) changes[k] = v
  }
  return Object.keys(changes).length === 0
    ? { op: 'unchanged', key, id: current.id, label }
    : { op: 'update', key, id: current.id, label, version: current.version, values: changes }
}

/** Plans the import of `issues` (open ones; closed ones are left out). */
export async function planImport(
  db: Kysely<Database>,
  issues: readonly GhIssue[],
): Promise<ImportPlan> {
  const ws = TEAM_WORKSPACE.id
  const hubRow = await db
    .selectFrom('folder')
    .select('id')
    .where('workspace_id', '=', ws)
    .where('id', '=', BUILD_HUB.id)
    .executeTakeFirst()
  const deleted = (await tombstoned(db, 'deleted_hub', ws, [BUILD_HUB.id])).size > 0
  const hub = deleted ? 'deleted' : hubRow ? 'present' : 'missing'
  if (hub === 'deleted') return { hub, writes: [], dependsOn: [] }

  const open = issues.filter((i) => i.state === 'OPEN').sort((a, b) => a.number - b.number)
  const milestones = new Map<number, NonNullable<GhIssue['milestone']>>()
  for (const i of open) if (i.milestone) milestones.set(i.milestone.number, i.milestone)

  const byKey = new Map<string, Current>()
  if (hub === 'present') {
    const rows = await db
      .selectFrom('item')
      .select(['id', 'folder_id', 'version', 'values', 'external_key'])
      .where('workspace_id', '=', ws)
      .where('hub_id', '=', BUILD_HUB.id)
      .where('external_key', 'is not', null)
      .execute()
    for (const r of rows) {
      if (r.external_key === null) continue
      byKey.set(r.external_key, {
        id: r.id,
        folderId: r.folder_id,
        version: r.version,
        values: r.values,
      })
    }
  }
  const ids = [...[...milestones.keys()].map(sprintId), ...open.map((i) => taskId(i.number))]
  const used = new Set<string>()
  for (let i = 0; i < ids.length; i += 1000) {
    const rows = await db
      .selectFrom('revision')
      .select('item_id')
      .distinct()
      .where('workspace_id', '=', ws)
      .where('item_id', 'in', ids.slice(i, i + 1000))
      .execute()
    for (const r of rows) used.add(r.item_id)
  }
  const gone =
    hub === 'present'
      ? await tombstoned(
          db,
          'deleted_attribute',
          ws,
          ATTRIBUTES.map((a) => a.id),
        )
      : new Set<string>()

  const writes: PlannedWrite[] = []
  /** Item IDs of the sprints and tasks that exist after this run. */
  const live = new Map<string, string>()
  for (const m of [...milestones.values()].sort((a, b) => a.number - b.number)) {
    const key = sprintKey(m.number)
    const w = planOne(
      key,
      sprintId(m.number),
      FOLDERS.sprints,
      m.title,
      { [ATTR.title]: m.title },
      // No Start: the lead sets it when the sprint opens, so a new milestone can't take over
      // the Board while the current sprint runs.
      { [ATTR.end]: m.dueOn ? m.dueOn.slice(0, 10) : null },
      byKey.get(key),
      used,
      gone,
    )
    writes.push(w)
    if (w.op !== 'deleted') live.set(key, w.id)
  }
  for (const i of open) {
    const key = taskKey(i.number)
    const sprint = i.milestone ? live.get(sprintKey(i.milestone.number)) : undefined
    const w = planOne(
      key,
      taskId(i.number),
      FOLDERS.tasks,
      `#${String(i.number)} ${i.title}`,
      { [ATTR.title]: i.title, [ATTR.issue]: i.url },
      {
        [ATTR.stage]: labelValue(i, 'stage:', STAGE_OPTIONS) ?? 'todo',
        [ATTR.role]: labelValue(i, 'role:', ROLE_OPTIONS),
        [ATTR.sprint]: sprint ? [sprint] : null,
        [ATTR.needsMaintainer]: i.labels.some((l) => l.name === 'needs-human'),
      },
      byKey.get(key),
      used,
      gone,
    )
    writes.push(w)
    if (w.op !== 'deleted') live.set(key, w.id)
  }
  // Tasks already in the hub by key (an issue closed since, or one an agent made) count as well.
  for (const [key, c] of byKey)
    if (c.folderId === FOLDERS.tasks && !live.has(key)) live.set(key, c.id)

  const dependsOn: ImportPlan['dependsOn'] = []
  if (!gone.has(ATTR.dependsOn)) {
    for (const i of open) {
      const key = taskKey(i.number)
      const id = live.get(key)
      if (id === undefined) continue
      const targets = dependsOnNumbers(i)
        .map((n) => live.get(taskKey(n)))
        .filter((t): t is string => t !== undefined)
      // Like the other hub-owned values, only for a task this run creates.
      if (targets.length === 0 || byKey.has(key)) continue
      dependsOn.push({ key, id, label: `#${String(i.number)} ${i.title}`, values: targets })
    }
  }
  return { hub, writes, dependsOn }
}

/** The plan as lines for the dry run and the summary. */
export function describePlan(plan: ImportPlan): string[] {
  if (plan.hub === 'deleted') return [HUB_DELETED_MESSAGE]
  const lines: string[] = []
  if (plan.hub === 'missing') {
    lines.push('create the Build hub: folders Board, Tasks and Sprints, and the Board view')
  }
  for (const w of plan.writes) {
    if (w.op === 'create') lines.push(`create ${w.key}: ${w.label}`)
    else if (w.op === 'update') {
      const names = Object.keys(w.values).map((k) => ATTRIBUTES.find((a) => a.id === k)?.name ?? k)
      lines.push(`change ${w.key}: ${w.label} (${names.join(', ')})`)
    } else if (w.op === 'deleted') lines.push(`skip ${w.key}: ${w.label} (deleted in the hub)`)
  }
  for (const d of plan.dependsOn) {
    lines.push(`set Depends on of ${d.key}: ${String(d.values.length)} tasks`)
  }
  const count = (op: PlannedWrite['op']) => plan.writes.filter((w) => w.op === op).length
  lines.push(
    `${String(count('create'))} to create, ${String(count('update'))} to change, ` +
      `${String(count('unchanged'))} unchanged, ${String(count('deleted'))} deleted in the hub`,
  )
  return lines
}

export const HUB_DELETED_MESSAGE =
  'the Build hub was deleted through the API, so nothing was imported. ' +
  'A deleted hub keeps its ID out of use; it comes back only on a fresh team database.'

// ----------------------------------------------------------------------------------------
// Applying it

export interface ImportFailure {
  key: string
  code: string
  message: string
}

export interface ImportResult {
  created: number
  updated: number
  unchanged: number
  deleted: number
  dependsOn: number
  failed: ImportFailure[]
}

const CAUSE = { note: 'Imported from GitHub by pnpm team:seed' }

/** Codes that are about one item; anything else stops the run. */
const PER_ITEM = new Set(['conflict', 'invalid_values', 'not_found', 'id_taken', 'key_taken'])

function failure(key: string, error: unknown): ImportFailure {
  if (!(error instanceof HttpError) || !PER_ITEM.has(error.code)) throw error
  const details = Array.isArray(error.extra['errors'])
    ? (error.extra['errors'] as unknown[]).map((e) => {
        const { attributeId, message } = (e ?? {}) as { attributeId?: unknown; message?: unknown }
        return `${String(attributeId)}: ${String(message)}`
      })
    : []
  return { key, code: error.code, message: details.join('; ') || error.message }
}

/** Writes the plan as the importer, one item per transaction. Rejections are listed, not fatal. */
export async function applyImport(db: Kysely<Database>, plan: ImportPlan): Promise<ImportResult> {
  const ws = TEAM_WORKSPACE.id
  const actor = IMPORT_ACTOR.id
  const result: ImportResult = {
    created: 0,
    updated: 0,
    unchanged: 0,
    deleted: 0,
    dependsOn: 0,
    failed: [],
  }
  for (const w of plan.writes) {
    try {
      if (w.op === 'create') {
        const { id, folderId, values, key } = w
        await createItem(db, ws, actor, { id, folderId, externalKey: key, values, cause: CAUSE })
        result.created++
      } else if (w.op === 'update') {
        const { version, values } = w
        await patchItem(db, ws, actor, w.id, { version, values, cause: CAUSE })
        result.updated++
      } else if (w.op === 'unchanged') result.unchanged++
      else result.deleted++
    } catch (error) {
      result.failed.push(failure(w.key, error))
    }
  }
  for (const d of plan.dependsOn) {
    const current = await db
      .selectFrom('item')
      .select(['version', 'values'])
      .where('workspace_id', '=', ws)
      .where('id', '=', d.id)
      .executeTakeFirst()
    // Created above unless it failed, which is listed already; set meanwhile: left as it is.
    if (!current || !empty(current.values[ATTR.dependsOn])) continue
    try {
      await patchItem(db, ws, actor, d.id, {
        version: current.version,
        values: { [ATTR.dependsOn]: d.values },
        cause: CAUSE,
      })
      result.dependsOn++
    } catch (error) {
      result.failed.push(failure(d.key, error))
    }
  }
  return result
}
