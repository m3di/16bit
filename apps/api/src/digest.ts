import {
  attributeTypes,
  freshForMs,
  MAX_DIGEST_BYTES,
  richTextPlainText,
  utf8ByteLength,
  type AggregateGroupKey,
  type Attribute,
  type Block,
  type BlockStatus,
  type Digest,
  type Item,
  type LinkedItem,
  type Measure,
  type MeasureValue,
  type RichTextDoc,
  type Subject,
} from '@16bit/core'
import type { Transaction } from 'kysely'
import type { Database } from './db/database.ts'
import { folderDefinitions } from './items.ts'
import { toAttribute } from './mappers.ts'
import { readViewData, type ViewDataOptions } from './view-data.ts'

// The digest (M5-02, D86): `GET /v1/workspaces/:w/folders/:folderId/view/digest?version=&tz=`.
// A folder's root view as compact Markdown, rendered from the view data of D83 (view-data.ts):
// the same snapshot, deadline, in-flight count and row-level security, so the text and the page
// can't disagree. Only the rendering is here; every number and row comes from `readViewData`.
//
// Rendering, block by block, in tree order:
// - the page title (or the folder's name) is `#`; a titled section `##`; a heading block keeps
//   its level within the page's outline, as the page does (render-tree.ts in apps/web);
// - text as written; columns only lay out, so their children follow one another;
// - a number one line ("Points done: 16 of 34", "Sprint day: 6 of 10");
// - list and table rows one line each ("- PT-12 Title · Stage: In QA · Points: 3"), a grouped
//   list one heading per group with its measures, a board one heading per column with its count;
//   "+N more" past the rows shown;
// - a chart a small table: one row per group ("11 of 12"), or per day of a burndown;
// - fields one line (inline) or one line per field (stacked);
// - a block whose status is not `ok` one line saying so;
// - a date past its attribute's `freshFor` gets " (stale)" (D69), by the snapshot's clock.
//
// Actors are their principal IDs, never names: the digest answers agents, who never read the
// member list (ROLES.md, D80). Each block is one chunk; past `MAX_DIGEST_BYTES` of UTF-8 the
// digest ends after the last whole chunk that fits, with `truncated`.

type Trx = Transaction<Database>

export interface DigestRequest {
  folderId: string
  version?: number | undefined
  tz?: string | undefined
}

/** Attributes read for a hub's names, as a hub description caps them (`MAX_HUB_ENTRIES`). */
const MAX_HUB_ATTRIBUTES = 1000

/** Relation targets named outside view data's `linked`, at most (one per item it may hold). */
const MAX_TARGETS = 1000

/** Longest text a value shows in one line; longer is cut with "…". */
const MAX_VALUE_CHARS = 200

interface HubRef {
  idPrefix: string
  titleAttributeId: string | null
}

/** What rendering needs beyond the view data, read in the same snapshot. */
interface Context {
  folderName: string
  hub: HubRef
  /** Hubs of linked items, for their keys and titles. */
  hubs: Map<string, HubRef>
  attributes: Map<string, Attribute>
  /** The attributes each table block's folder shows, in order. */
  columns: Map<string, Attribute[]>
  /**
   * Relation targets the view data did not expand (a table's), by ID: their title or key, read
   * as the caller; "No access" for one the caller can't read. One past `MAX_TARGETS` is not
   * here and shows its ID.
   */
  targets: Map<string, string>
  tz: string
  nowMs: number
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim()
const clip = (text: string) =>
  text.length > MAX_VALUE_CHARS ? `${text.slice(0, MAX_VALUE_CHARS - 1)}…` : text
const cell = (text: string) => text.replace(/\|/g, '\\|')
const quote = (id: string) => `"${id}"`
const number = new Intl.NumberFormat('en')
const isEmpty = (value: unknown) =>
  value === null || value === undefined || (Array.isArray(value) && value.length === 0)

/** A date with time in the request's zone, as `YYYY-MM-DD HH:mm`. */
function instant(value: string, tz: string): string {
  const at = new Date(value)
  if (Number.isNaN(at.getTime())) return value
  let parts: Intl.DateTimeFormatPart[]
  try {
    parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(at)
  } catch {
    // Known to Postgres but not to Intl (view-data.ts does the same): UTC.
    return `${at.toISOString().slice(0, 10)} ${at.toISOString().slice(11, 16)}`
  }
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? ''
  return `${part('year')}-${part('month')}-${part('day')} ${part('hour')}:${part('minute')}`
}

/** A date value as shown, with " (stale)" past its attribute's `freshFor` (D69). */
function dateText(attribute: Attribute | undefined, value: string, ctx: Context): string {
  const config = attribute?.type === 'date' ? attribute.config : undefined
  const text = config?.includeTime ? instant(value, ctx.tz) : value.slice(0, 10)
  const fresh = config?.freshFor ? freshForMs(config.freshFor) : null
  // A calendar date counts from its UTC midnight, as it is indexed; at exactly `freshFor` old
  // a value is still fresh, as `is_stale` reads it.
  const stale = fresh !== null && Date.parse(value) < ctx.nowMs - fresh
  return stale ? `${text} (stale)` : text
}

type Named = Pick<Item, 'seqId' | 'values'>

/** An item's key in its hub, `PT-12`. */
const keyOf = (item: Named, hub: HubRef | undefined) =>
  `${hub?.idPrefix ?? ''}-${String(item.seqId)}`

function titleOf(item: Named, hub: HubRef | undefined): string {
  const id = hub?.titleAttributeId
  const value = id ? item.values[id] : undefined
  return typeof value === 'string' ? clip(oneLine(value)) : ''
}

/** A linked item as a relation value shows it: its title, else its key. */
function linkedText(id: string, linked: Record<string, LinkedItem> | undefined, ctx: Context) {
  const l = linked?.[id]
  if (l?.access === 'none') return 'No access'
  if (l?.access === 'read') {
    const hub = ctx.hubs.get(l.item.hubId)
    return titleOf(l.item, hub) || keyOf(l.item, hub)
  }
  return ctx.targets.get(id) ?? id
}

/** A value as one line of text, or `undefined` when it is empty. */
function valueText(
  attribute: Attribute,
  value: unknown,
  ctx: Context,
  linked?: Record<string, LinkedItem>,
): string | undefined {
  if (isEmpty(value)) return undefined
  const list = Array.isArray(value) ? value.map(String) : []
  switch (attribute.type) {
    case 'text':
    case 'url':
      return typeof value === 'string' ? clip(oneLine(value)) : undefined
    case 'number':
      return typeof value === 'number'
        ? attributeTypes.number.render(value, attribute.config)
        : undefined
    case 'boolean':
      return typeof value === 'boolean' ? (value ? 'Yes' : 'No') : undefined
    case 'date':
      return typeof value === 'string' ? dateText(attribute, value, ctx) : undefined
    case 'select':
      return typeof value === 'string'
        ? attributeTypes.select.render(value, attribute.config)
        : undefined
    case 'multi_select':
      return attributeTypes.multi_select.render(list, attribute.config)
    case 'auto_id':
      return typeof value === 'number'
        ? attributeTypes.auto_id.render(value, attribute.config)
        : undefined
    case 'actor':
      return list.join(', ')
    case 'relation':
      return list.map((id) => linkedText(id, linked, ctx)).join(', ')
    case 'rich_text':
      return typeof value === 'object'
        ? clip(oneLine(richTextPlainText(value as RichTextDoc))) || undefined
        : undefined
  }
}

/** One row of a list, board or table: `- PT-12 Title · Stage: In QA · Points: 3`. */
function row(
  item: Item,
  fields: readonly { attribute: string; emptyText?: string | undefined }[],
  ctx: Context,
  linked?: Record<string, LinkedItem>,
): string {
  const parts = [`${keyOf(item, ctx.hub)} ${titleOf(item, ctx.hub)}`.trim()]
  for (const f of fields) {
    if (f.attribute === ctx.hub.titleAttributeId) continue
    const a = ctx.attributes.get(f.attribute)
    if (!a) continue
    const text = valueText(a, item.values[a.id], ctx, linked) ?? f.emptyText
    if (text !== undefined) parts.push(`${a.name}: ${text}`)
  }
  return `- ${parts.join(' · ')}`
}

const more = (total: number, shown: number) =>
  total > shown ? [`+${number.format(total - shown)} more`] : []

/** A group's name, as the page labels it (format.ts in apps/web). */
function groupLabel(key: AggregateGroupKey, attribute: Attribute | undefined, ctx: Context) {
  switch (key.kind) {
    case 'all':
      return ''
    case 'empty':
      return attribute ? `No ${attribute.name.toLowerCase()}` : 'No value'
    case 'no_access':
      return 'Items you cannot see'
    case 'other':
      return 'Other'
    case 'value': {
      if (key.label) return oneLine(key.label)
      if (!attribute) return String(key.value)
      if (typeof key.value === 'boolean') {
        return key.value ? attribute.name : `Not ${attribute.name.toLowerCase()}`
      }
      if (attribute.type === 'date') return String(key.value).slice(0, 10)
      if (attribute.type === 'actor' || attribute.type === 'relation') return String(key.value)
      return valueText(attribute, key.value, ctx) ?? String(key.value)
    }
  }
}

/** A measure's value as a number or bar shows it; `null` as "—". */
function measureValue(measure: Measure, value: MeasureValue | undefined, ctx: Context): string {
  if (value === null || value === undefined) return '—'
  if (typeof value === 'number') return number.format(value)
  const a = measure.attribute ? ctx.attributes.get(measure.attribute) : undefined
  return dateText(a, value, ctx)
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many)

/** A measure as a group heading says it ("19 points", "1 without points"). */
function measureText(measure: Measure, value: MeasureValue | undefined, ctx: Context): string {
  const a = measure.attribute ? ctx.attributes.get(measure.attribute) : undefined
  const name = a?.name.toLowerCase() ?? ''
  if (value === null || value === undefined) {
    return measure.fn === 'sum' || measure.fn === 'avg' ? `No ${name}` : ''
  }
  if (typeof value === 'string') {
    const d = dateText(a, value, ctx)
    return measure.fn === 'earliest' ? `Earliest ${d}` : measure.fn === 'latest' ? `Latest ${d}` : d
  }
  const n = number.format(value)
  switch (measure.fn) {
    case 'count':
      return `${n} ${plural(value, 'item', 'items')}`
    case 'count_empty':
      return `${n} without ${name}`
    case 'count_not_empty':
      return `${n} with ${name}`
    case 'count_unique':
      return `${n} different ${name}`
    case 'count_true':
      return `${n} ${name}`
    case 'count_false':
      return `${n} not ${name}`
    case 'sum':
      return `${n} ${name}`
    case 'avg':
      return `${n} ${name} on average`
    case 'min':
      return `Lowest ${name} ${n}`
    case 'max':
      return `Highest ${name} ${n}`
    default:
      return n
  }
}

/** The first day of the bucket a date falls in, as the page groups rows (format.ts). */
function bucketStart(value: string, bucket: 'day' | 'week' | 'month'): string {
  const day = value.slice(0, 10)
  if (bucket === 'day') return day
  if (bucket === 'month') return `${day.slice(0, 7)}-01`
  const d = new Date(`${day}T00:00:00Z`)
  if (Number.isNaN(d.getTime())) return day
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7))
  return d.toISOString().slice(0, 10)
}

/** Whether a row falls in a group, by its value; hidden and folded groups hold no rows. */
function inGroup(
  item: Item,
  key: AggregateGroupKey,
  attribute: Attribute,
  bucket: 'day' | 'week' | 'month' | undefined,
) {
  const value = item.values[attribute.id]
  switch (key.kind) {
    case 'all':
      return true
    case 'empty':
      return isEmpty(value)
    case 'value':
      if (Array.isArray(value)) return value.map(String).includes(String(key.value))
      if (bucket && typeof value === 'string' && typeof key.value === 'string') {
        return bucketStart(value, bucket) === key.value.slice(0, 10)
      }
      return value === key.value
    default:
      return false
  }
}

const TYPE_NAMES: Record<string, string> = {
  table: 'Table',
  list: 'List',
  board: 'Board',
  number: 'Number',
  chart: 'Chart',
  fields: 'Fields',
}

/** How a status line names its block: its label, else its type and ID. */
function blockName(block: Block): string {
  const label = (block.config as { label?: string }).label
  return label ?? `${TYPE_NAMES[block.type] ?? block.type} ${quote(block.id)}`
}

/** One line for a block that is not `ok`. */
function statusLine(block: Block, status: BlockStatus | undefined): string {
  const name = blockName(block)
  switch (status?.status) {
    case 'invalid':
      return `${name}: needs fixing (${status.errors.map((e) => oneLine(e.message)).join('; ')}).`
    case 'not_found':
      return `${name}: the item is not available.`
    case 'unresolved':
      return `${name}: nothing to show yet; it depends on ${status.blocks.map(quote).join(', ')}, which found no item.`
    case 'error':
      return status.error === 'timeout'
        ? `${name}: could not load in time.`
        : status.error === 'item_cap'
          ? `${name}: could not load; the page holds too many items.`
          : `${name}: could not load.`
    default:
      return `${name}: could not load.`
  }
}

const heading = (level: number, text: string) => `${'#'.repeat(level)} ${oneLine(text)}`

/** A data block's text, from its `ok` data. `outline` is the level of the heading above it. */
function dataBlock(block: Block, status: BlockStatus | undefined, outline: number, ctx: Context) {
  if (status?.status !== 'ok') return statusLine(block, status)
  const data = status.data
  const lines: string[] = []
  switch (block.type) {
    case 'table': {
      if (data.kind !== 'items') break
      const fields = (ctx.columns.get(block.config.binding.folderId) ?? []).map((a) => ({
        attribute: a.id,
      }))
      if (data.items.length === 0) return 'No items here yet.'
      lines.push(...data.items.map((item) => row(item, fields, ctx)))
      lines.push(...more(data.total, data.items.length))
      return lines.join('\n')
    }
    case 'list': {
      if (data.kind !== 'items') break
      const { fields, groupBy } = block.config
      const line = (item: Item) => row(item, fields, ctx, data.linked)
      if (data.items.length === 0 && !data.groups?.length) return 'No items.'
      const attribute = groupBy ? ctx.attributes.get(groupBy.attribute) : undefined
      if (!groupBy || !data.groups || !attribute) {
        lines.push(...data.items.map(line))
      } else {
        for (const g of data.groups) {
          const said = groupBy.measures.length > 0 ? groupBy.measures : [{ fn: 'count' as const }]
          const measures = said.map((m, i) => measureText(m, g.values[i], ctx)).filter(Boolean)
          const title = [groupLabel(g.key, attribute, ctx), ...measures].join(' · ')
          const rows = data.items.filter((item) => inGroup(item, g.key, attribute, groupBy.bucket))
          lines.push(heading(outline + 1, title), ...rows.map(line), '')
        }
        lines.pop()
      }
      lines.push(...more(data.total, data.items.length))
      return lines.join('\n')
    }
    case 'board': {
      if (data.kind !== 'board') break
      const { column, fields } = block.config
      const attribute = ctx.attributes.get(column.attribute)
      for (const col of block.config.column.options) {
        const answer = data.columns.find((c) => c.option === col.option)
        const items = answer?.items ?? []
        const total = answer?.total ?? items.length
        const label =
          attribute?.type === 'select'
            ? (attribute.config.options.find((o) => o.id === col.option)?.label ?? col.option)
            : col.option
        lines.push(heading(outline + 1, `${label} (${number.format(total)})`))
        if (items.length === 0) {
          lines.push(col.emptyText ?? block.config.emptyText ?? 'Nothing here.')
        } else {
          lines.push(...items.map((item) => row(item, fields, ctx, data.linked)))
          lines.push(...more(total, items.length))
        }
        lines.push('')
      }
      lines.pop()
      return lines.join('\n')
    }
    case 'number': {
      const c = block.config
      if (c.kind === 'days' && data.kind === 'days') {
        const label = c.label ?? 'Day'
        if (data.of === null) return `${label}: no dates`
        if (data.day === null) return `${label}: outside its dates`
        return `${label}: ${number.format(data.day)} of ${number.format(data.of)}`
      }
      if (c.kind === 'aggregate' && data.kind === 'aggregate') {
        const a = c.value.attribute ? ctx.attributes.get(c.value.attribute) : undefined
        const label = c.label ?? a?.name ?? 'Items'
        const values = data.groups[0]?.values ?? []
        if (values[0] === null || values[0] === undefined) return `${label}: no value`
        const value = measureValue(c.value, values[0], ctx)
        return c.total
          ? `${label}: ${value} of ${measureValue(c.total, values[1], ctx)}`
          : `${label}: ${value}`
      }
      break
    }
    case 'chart': {
      const c = block.config
      if (c.label) lines.push(`**${oneLine(c.label)}**`, '')
      if (c.kind === 'bars' && data.kind === 'aggregate') {
        const attribute = ctx.attributes.get(c.groupBy.attribute)
        if (data.groups.length === 0) return [...lines, 'No items.'].join('\n')
        lines.push(`| ${cell(attribute?.name ?? 'Group')} | Value |`, '|---|---|')
        for (const g of data.groups) {
          const values = c.measures.map((m, i) => measureValue(m, g.values[i], ctx))
          lines.push(`| ${cell(groupLabel(g.key, attribute, ctx))} | ${values.join(' of ')} |`)
        }
        return lines.join('\n')
      }
      if (c.kind === 'burndown' && data.kind === 'burndown') {
        if (data.total === 0) return [...lines, 'Nothing to burn down.'].join('\n')
        lines.push(
          `Total ${number.format(data.total)}, ${data.start} to ${data.end}, today ${data.today}.`,
          '',
          '| Day | Remaining |',
          '|---|---|',
          ...data.days.map(
            (d) => `| ${d.date} | ${d.remaining === null ? '—' : number.format(d.remaining)} |`,
          ),
        )
        return lines.join('\n')
      }
      break
    }
    case 'fields': {
      if (data.kind !== 'item') break
      if (!data.item) return `${blockName(block)}: no item matches.`
      const item = data.item
      const fields = block.config.fields.flatMap((id) => {
        const a = ctx.attributes.get(id)
        if (!a) return []
        return [`${a.name}: ${valueText(a, item.values[id], ctx, data.linked) ?? 'Empty'}`]
      })
      return block.config.layout === 'inline'
        ? fields.join(' · ')
        : fields.map((f) => `- ${f}`).join('\n')
    }
    default:
      break
  }
  return statusLine(block, { status: 'error', error: 'internal' })
}

/** The tree as chunks of Markdown, one per block that shows something, in page order. */
function render(root: Block, blocks: Record<string, BlockStatus>, ctx: Context): string[] {
  const chunks: string[] = []
  const title = root.type === 'page' ? (root.config.title ?? ctx.folderName) : ctx.folderName
  chunks.push(heading(1, title))
  const visit = (block: Block, outline: number) => {
    let childOutline = outline
    switch (block.type) {
      case 'page':
      case 'columns':
        break
      case 'section':
        if (block.config.title) {
          chunks.push(heading(2, block.config.title))
          childOutline = 2
        }
        break
      case 'heading':
        chunks.push(
          heading(Math.min(Math.max(block.config.level, 2), outline + 1), block.config.text),
        )
        break
      case 'text':
        chunks.push(block.config.text.trim())
        break
      default:
        // Every other type is a data block (`BLOCK_TYPES`).
        chunks.push(dataBlock(block, blocks[block.id], outline, ctx))
    }
    for (const child of block.children ?? []) visit(child, childOutline)
  }
  visit(root, 1)
  if (chunks.length === 1) chunks.push('This view has no blocks yet.')
  return chunks
}

/** The chunks joined, ending after the last whole chunk within `MAX_DIGEST_BYTES`. */
export function capDigest(
  chunks: readonly string[],
  maxBytes: number = MAX_DIGEST_BYTES,
): { markdown: string; truncated: boolean } {
  let markdown = ''
  let bytes = 0
  for (const chunk of chunks) {
    const piece = `${chunk}\n\n`
    const size = utf8ByteLength(piece)
    // The last chunk's trailing blank line is trimmed below, so it may end at the cap exactly.
    if (bytes + size - 1 > maxBytes)
      return { markdown: markdown.replace(/\n+$/, '\n'), truncated: true }
    markdown += piece
    bytes += size
  }
  return { markdown: markdown.replace(/\n+$/, '\n'), truncated: false }
}

/** The context rendering needs, read in the view data's snapshot. */
async function context(
  trx: Trx,
  workspaceId: string,
  folderId: string,
  read: Awaited<ReturnType<typeof readViewData>>,
): Promise<Context> {
  const hubRow = (row: { id_prefix: string; title_attribute_id: string | null }): HubRef => ({
    idPrefix: row.id_prefix,
    titleAttributeId: row.title_attribute_id,
  })
  const attributes = await trx
    .selectFrom('attribute')
    .selectAll()
    .where('workspace_id', '=', workspaceId)
    .where('hub_id', '=', read.hubId)
    .orderBy('id')
    .limit(MAX_HUB_ATTRIBUTES)
    .execute()
  const byId = new Map(attributes.map((row) => [row.id, toAttribute(row)]))
  const relations = [...byId.values()].filter((a) => a.type === 'relation').map((a) => a.id)

  const linkedHubs = new Set<string>()
  const tables = new Set<string>()
  const unexpanded = new Set<string>()
  for (const status of Object.values(read.data.blocks)) {
    if (status.status !== 'ok') continue
    const data = status.data
    const linked = 'linked' in data ? (data.linked ?? {}) : {}
    for (const l of Object.values(linked)) {
      if (l.access === 'read') linkedHubs.add(l.item.hubId)
    }
    const items =
      data.kind === 'items'
        ? data.items
        : data.kind === 'board'
          ? data.columns.flatMap((c) => c.items)
          : data.kind === 'item' && data.item
            ? [data.item]
            : []
    for (const item of items) {
      for (const id of relations) {
        const value = item.values[id]
        if (!Array.isArray(value)) continue
        for (const target of value) if (!(target in linked)) unexpanded.add(target)
      }
    }
  }
  // At most MAX_VIEW_DATA_ITEMS rows, each with a few relation values: bounded, and capped.
  const looked = [...unexpanded].slice(0, MAX_TARGETS)
  const targetRows =
    looked.length === 0
      ? []
      : await trx
          .selectFrom('item')
          .select(['id', 'hub_id', 'seq_id', 'values'])
          .where('workspace_id', '=', workspaceId)
          .where('id', 'in', looked)
          .execute()
  for (const t of targetRows) linkedHubs.add(t.hub_id)
  const walk = (block: Block) => {
    if (block.type === 'table') tables.add(block.config.binding.folderId)
    for (const child of block.children ?? []) walk(child)
  }
  walk(read.tree.root)
  linkedHubs.add(read.hubId)

  const folders = await trx
    .selectFrom('folder')
    .select(['id', 'name', 'id_prefix', 'title_attribute_id'])
    .where('workspace_id', '=', workspaceId)
    .where('id', 'in', [...new Set([folderId, ...linkedHubs])])
    .execute()
  const hubs = new Map(folders.filter((f) => linkedHubs.has(f.id)).map((f) => [f.id, hubRow(f)]))
  // Links are removed with their target (D7), so one not read here is one the caller can't see.
  const targets = new Map(looked.map((id) => [id, 'No access']))
  for (const [id, text] of targetRows.map((t) => {
    const item = { seqId: t.seq_id, values: t.values }
    const hub = hubs.get(t.hub_id)
    return [t.id, titleOf(item, hub) || keyOf(item, hub)] as const
  })) {
    targets.set(id, text)
  }
  const columns = new Map<string, Attribute[]>()
  for (const id of tables) {
    columns.set(
      id,
      (await folderDefinitions(trx, workspaceId, id)).map((d) => d.attribute),
    )
  }
  return {
    folderName: folders.find((f) => f.id === folderId)?.name ?? '',
    hub: hubs.get(read.hubId) ?? { idPrefix: '', titleAttributeId: null },
    hubs,
    attributes: byId,
    columns,
    targets,
    tz: read.tz,
    nowMs: read.nowMs,
  }
}

/**
 * The folder's digest for `me`, in its snapshot transaction: 404 for a hidden or missing
 * folder, 409 `stale` when `version` is given and the tree moved, 422 for an unknown `tz`.
 */
export async function digest(
  trx: Trx,
  workspaceId: string,
  me: Subject,
  request: DigestRequest,
  options: ViewDataOptions & { maxBytes?: number } = {},
): Promise<Digest> {
  const read = await readViewData(trx, workspaceId, me, request, options)
  const ctx = await context(trx, workspaceId, request.folderId, read)
  const { markdown, truncated } = capDigest(
    render(read.tree.root, read.data.blocks, ctx),
    options.maxBytes,
  )
  return { seq: read.data.seq, version: read.data.version, markdown, truncated }
}
