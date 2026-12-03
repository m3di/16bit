import {
  attributeTypes,
  freshForMs,
  MAX_DIGEST_BYTES,
  MAX_DIGEST_DOCUMENT_BYTES,
  richTextPlainText,
  richTextToMarkdown,
  utf8ByteLength,
  type ActivityEntry,
  type AggregateGroupKey,
  type Attribute,
  type Block,
  type BlockStatus,
  type Comment,
  type Digest,
  type Item,
  type LinkedItem,
  type Measure,
  type MeasureValue,
  type PrincipalRef,
  type RichTextDoc,
  type Subject,
} from '@16bit/core'
import { sql, type Transaction } from 'kysely'
import { readableHubs } from './access.ts'
import type { Database } from './db/database.ts'
import { sqlState } from './http.ts'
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
// - a document its attribute's Markdown, headings moved below the block's outline, cut at a line
//   to 2 KiB (D101);
// - comments one line each, oldest first, `- <name>, <date>: <markdown on one line>`, and
//   activity one line per entry, newest first: a comment as that, a revision as
//   `- <name>, <date>: Updated Stage: In QA; Points: 3 · <cause note>`; each line's text at most
//   500 characters, and a line saying so when older ones are not shown;
// - a block whose status is not `ok` one line saying so;
// - a date past its attribute's `freshFor` gets " (stale)" (D69), by the snapshot's clock.
//
// Actors are their principal IDs, never names: the digest answers agents, who never read the
// member list (ROLES.md, D80). Comment and activity lines are the exception: their view data
// names the principals in them (D106), and each line starts with that name. Every name or label
// a hub admin wrote (attribute, option, block label, empty text) passes `label`, so none can
// break a line or start Markdown structure; text
// blocks keep their lines, each with a leading marker escaped. Each block is one chunk; past
// `MAX_DIGEST_BYTES` of UTF-8 the digest ends after the last whole chunk that fits, with
// `truncated` and a last line saying so.
//
// The names come from the same snapshot, under the same deadline: the hub's attributes, prefix
// and title attribute, the folder's name and the tables' columns before the blocks run (view
// data's `prelude`); the titles of relation targets the blocks didn't expand after them, in
// what is left of the deadline. If that read runs out, those targets show their IDs.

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

/** Longest text a comment or activity line shows; the whole text is on the comments route. */
const MAX_ENTRY_CHARS = 500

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
/** A backslash before a Markdown marker at the start of a line (`#`, `-`, `>`, `|`, `1.` ...). */
const escapeLead = (line: string) =>
  line.replace(/^(\s*)([#>|*+\-=~`_])/, '$1\\$2').replace(/^(\s*)(\d+)([.)])/, '$1$2\\$3')
/** Any authored name or label, as it reaches the output: one line, no leading marker. */
const label = (text: string) => escapeLead(oneLine(text))
const clip = (text: string, max = MAX_VALUE_CHARS) =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text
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
    // A hub not named in time (the target read ran out): the item's ID.
    return hub ? titleOf(l.item, hub) || keyOf(l.item, hub) : l.item.id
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
        ? label(attributeTypes.select.render(value, attribute.config))
        : undefined
    case 'multi_select':
      return label(attributeTypes.multi_select.render(list, attribute.config))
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
    const text = valueText(a, item.values[a.id], ctx, linked) ?? (f.emptyText && label(f.emptyText))
    if (text !== undefined) parts.push(`${label(a.name)}: ${text}`)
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
      return attribute ? `No ${label(attribute.name.toLowerCase())}` : 'No value'
    case 'no_access':
      return 'Items you cannot see'
    case 'other':
      return 'Other'
    case 'value': {
      if (key.label) return label(key.label)
      if (!attribute) return String(key.value)
      if (typeof key.value === 'boolean') {
        return key.value ? label(attribute.name) : `Not ${label(attribute.name.toLowerCase())}`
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
  const name = a ? label(a.name.toLowerCase()) : ''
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

const dayFormats = new Map<string, Intl.DateTimeFormat | null>()

/** The calendar day of an instant in `tz`, `YYYY-MM-DD`; `undefined` for a bad value or zone. */
function localDay(value: string, tz: string): string | undefined {
  const at = new Date(value)
  if (Number.isNaN(at.getTime())) return undefined
  let format = dayFormats.get(tz)
  if (format === undefined) {
    try {
      format = new Intl.DateTimeFormat('en-CA', { timeZone: tz })
    } catch {
      // Known to Postgres but not to Intl, as in `instant`: the stored (UTC) day.
      format = null
    }
    dayFormats.set(tz, format)
  }
  return format?.format(at)
}

/**
 * The first day of the bucket a date falls in, as the page groups rows (format.ts): the day,
 * its week (from Monday) or month. With `tz`, a date with time is first put on its calendar day
 * in that zone (D81), as `/aggregate` buckets it; without, on its stored (UTC) day.
 */
export function bucketStart(value: string, bucket: 'day' | 'week' | 'month', tz?: string): string {
  const day = (value.length > 10 && tz && localDay(value, tz)) || value.slice(0, 10)
  if (bucket === 'day') return day
  if (bucket === 'month') return `${day.slice(0, 7)}-01`
  const d = new Date(`${day}T00:00:00Z`)
  if (Number.isNaN(d.getTime())) return day
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7))
  return d.toISOString().slice(0, 10)
}

/**
 * Whether a row falls in a group, by its value; hidden and folded groups hold no rows. Dates
 * bucket as `/aggregate` keys them: by day when no bucket is set, a date with time on its day in
 * `tz`, a calendar date on its own day.
 */
export function inGroup(
  item: Item,
  key: AggregateGroupKey,
  attribute: Attribute,
  bucket: 'day' | 'week' | 'month' | undefined,
  tz: string,
) {
  const value = item.values[attribute.id]
  const isDate = attribute.type === 'date'
  const by = bucket ?? (isDate ? 'day' : undefined)
  const zone = isDate && attribute.config.includeTime ? tz : undefined
  switch (key.kind) {
    case 'all':
      return true
    case 'empty':
      return isEmpty(value)
    case 'value':
      if (Array.isArray(value)) return value.map(String).includes(String(key.value))
      if (by && typeof value === 'string' && typeof key.value === 'string') {
        return bucketStart(value, by, zone) === key.value.slice(0, 10)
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
  document: 'Document',
  comments: 'Comments',
  activity: 'Activity',
}

/** How a status line names its block: its label, else its type and ID. */
function blockName(block: Block): string {
  const own = (block.config as { label?: string }).label
  return own ? label(own) : `${TYPE_NAMES[block.type] ?? block.type} ${quote(block.id)}`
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

/**
 * The longest start of `text` within `maxBytes` of UTF-8, never ending inside a surrogate pair.
 * `maxBytes` characters are at least `maxBytes` bytes, so only that much is searched.
 */
function cutToBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  let lo = 0
  let hi = Math.min(text.length, maxBytes)
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (utf8ByteLength(text.slice(0, mid)) <= maxBytes) lo = mid
    else hi = mid - 1
  }
  const code = text.charCodeAt(lo - 1)
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? lo - 1 : lo)
}

/** A fence line, at any indent: a code block in a list item is indented. */
const FENCE = /^(\s*)(`{3,})\s*$/

interface Fence {
  indent: string
  marker: string
}

/**
 * `markdown` cut after its last whole line within `maxBytes` of UTF-8, with a last line saying
 * so; a code fence the cut leaves open is closed at its opener's indent. A first line longer
 * than that is cut inside. Linear in the input.
 */
export function cutMarkdown(markdown: string, maxBytes: number = MAX_DIGEST_DOCUMENT_BYTES) {
  if (utf8ByteLength(markdown) <= maxBytes) return markdown
  const tail = `… (cut at ${String(maxBytes / 1024)} KiB)`
  const tailBytes = utf8ByteLength(tail)
  const kept: string[] = []
  // Bytes of the kept lines, each with the line break after it.
  let used = 0
  let fence: Fence | null = null
  const closing = (f: Fence | null) => (f ? `${f.indent}${f.marker}` : null)
  const closingBytes = (f: Fence | null) => (f ? utf8ByteLength(closing(f) ?? '') + 1 : 0)
  for (const line of markdown.split('\n')) {
    const match = FENCE.exec(line)
    let next: Fence | null = fence
    if (match) {
      const indent = match[1] ?? ''
      const marker = match[2] ?? ''
      if (fence === null) next = { indent, marker }
      else if (marker.length >= fence.marker.length) next = null
    }
    const size = utf8ByteLength(line) + 1
    if (used + size + closingBytes(next) + tailBytes > maxBytes) {
      if (kept.length === 0) {
        const cut = cutToBytes(line, maxBytes - tailBytes - 1 - utf8ByteLength('…'))
        if (cut.length > 0) kept.push(`${cut}…`)
      }
      break
    }
    kept.push(line)
    used += size
    fence = next
  }
  const close = closing(fence)
  return [...kept, ...(close === null ? [] : [close]), tail].join('\n')
}

/**
 * A rich text document with its headings (levels 3 and 4) moved just below `outline`, so they
 * nest in the page's: a level 3 heading under a section's `##` becomes `###`.
 */
function nested(doc: RichTextDoc, outline: number): RichTextDoc {
  return {
    ...doc,
    content: doc.content.map((block) =>
      block.type === 'heading'
        ? ({
            ...block,
            attrs: { ...block.attrs, level: Math.min(6, outline + block.attrs.level - 2) },
          } as typeof block)
        : block,
    ),
  }
}

/** Whoever an entry names, by the names its block's view data carries (D106), else the ID. */
const nameOf = (id: string, principals: readonly PrincipalRef[]) => {
  const ref = principals.find((p) => p.id === id)
  return ref ? label(ref.name) : id
}

/** `- <name>, <date>: <text>`, the text on one line and clipped. */
const entryLine = (who: string, at: string, text: string, ctx: Context) =>
  `- ${who}, ${instant(at, ctx.tz)}: ${clip(oneLine(text), MAX_ENTRY_CHARS)}`

function commentLine(comment: Comment, principals: readonly PrincipalRef[], ctx: Context) {
  const who = nameOf(comment.author, principals)
  return entryLine(who, comment.createdAt, comment.markdown ?? 'Comment deleted', ctx)
}

const VERBS = { create: 'Created', update: 'Updated', delete: 'Deleted' } as const

/** A revision as one line: what it did, the values it wrote, and its cause's note. */
function revisionLine(
  entry: Extract<ActivityEntry, { kind: 'revision' }>,
  principals: readonly PrincipalRef[],
  ctx: Context,
) {
  const parts: string[] = [VERBS[entry.op]]
  const patch = entry.patch
  if (patch && patch.op !== 'delete') {
    // In the hub's attribute order; an attribute removed since, or one a create left empty,
    // shows nothing.
    const values = [...ctx.attributes.values()].flatMap((a) => {
      if (!Object.hasOwn(patch.values, a.id)) return []
      const value = patch.values[a.id]
      if (patch.op === 'create' && isEmpty(value)) return []
      return [`${label(a.name)}: ${valueText(a, value, ctx) ?? 'Empty'}`]
    })
    if (values.length > 0) parts.push(values.join('; '))
  }
  const note = entry.cause?.note
  const text = parts.join(' ') + (note ? ` · ${note}` : '')
  return entryLine(nameOf(entry.actor, principals), entry.at, text, ctx)
}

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
          const rows = data.items.filter((item) =>
            inGroup(item, g.key, attribute, groupBy.bucket, ctx.tz),
          )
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
        const name =
          attribute?.type === 'select'
            ? (attribute.config.options.find((o) => o.id === col.option)?.label ?? col.option)
            : col.option
        lines.push(heading(outline + 1, `${label(name)} (${number.format(total)})`))
        if (items.length === 0) {
          lines.push(label(col.emptyText ?? block.config.emptyText ?? 'Nothing here.'))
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
        const name = label(c.label ?? 'Day')
        if (data.of === null) return `${name}: no dates`
        if (data.day === null) return `${name}: outside its dates`
        return `${name}: ${number.format(data.day)} of ${number.format(data.of)}`
      }
      if (c.kind === 'aggregate' && data.kind === 'aggregate') {
        const a = c.value.attribute ? ctx.attributes.get(c.value.attribute) : undefined
        const name = label(c.label ?? a?.name ?? 'Items')
        const values = data.groups[0]?.values ?? []
        if (values[0] === null || values[0] === undefined) return `${name}: no value`
        const value = measureValue(c.value, values[0], ctx)
        return c.total
          ? `${name}: ${value} of ${measureValue(c.total, values[1], ctx)}`
          : `${name}: ${value}`
      }
      break
    }
    case 'chart': {
      const c = block.config
      if (c.label) lines.push(`**${oneLine(c.label).replace(/\*/g, '\\*')}**`, '')
      if (c.kind === 'bars' && data.kind === 'aggregate') {
        const attribute = ctx.attributes.get(c.groupBy.attribute)
        if (data.groups.length === 0) return [...lines, 'No items.'].join('\n')
        lines.push(`| ${cell(label(attribute?.name ?? 'Group'))} | Value |`, '|---|---|')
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
        return [`${label(a.name)}: ${valueText(a, item.values[id], ctx, data.linked) ?? 'Empty'}`]
      })
      return block.config.layout === 'inline'
        ? fields.join(' · ')
        : fields.map((f) => `- ${f}`).join('\n')
    }
    case 'document': {
      if (data.kind !== 'item') break
      if (!data.item) return `${blockName(block)}: no item matches.`
      const value = data.item.values[block.config.attribute]
      // `checkViewTree` made it a rich text attribute, so a value is a document.
      const doc = value && typeof value === 'object' && !Array.isArray(value) ? value : null
      const markdown = doc ? richTextToMarkdown(nested(doc, outline)).trim() : ''
      return markdown ? cutMarkdown(markdown) : 'Empty.'
    }
    case 'comments': {
      if (data.kind !== 'comments') break
      if (!data.item) return `${blockName(block)}: no item matches.`
      if (data.comments.length === 0) return 'No comments yet.'
      if (data.more) lines.push('Older comments are not shown.')
      lines.push(...data.comments.map((c) => commentLine(c, data.principals, ctx)))
      return lines.join('\n')
    }
    case 'activity': {
      if (data.kind !== 'activity') break
      if (!data.item) return `${blockName(block)}: no item matches.`
      if (data.entries.length === 0) return 'No activity yet.'
      for (const entry of data.entries) {
        lines.push(
          entry.kind === 'comment'
            ? commentLine(entry.comment, data.principals, ctx)
            : revisionLine(entry, data.principals, ctx),
        )
      }
      if (data.more) lines.push('Older activity is not shown.')
      return lines.join('\n')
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
        // Plain text (D77): its lines kept, none able to start a heading, list or table.
        chunks.push(
          block.config.text
            .trim()
            .split(/\r?\n/)
            .map((line) => escapeLead(line.trimEnd()))
            .join('\n')
            .replace(/\n{2,}/g, '\n'),
        )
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

/** The last line of a digest that was cut. */
export const cutLine = (maxBytes: number) => `… (cut at ${String(maxBytes / 1024)} KiB)`

/**
 * The chunks joined, ending after the last whole chunk within `maxBytes` of UTF-8. A cut digest
 * ends with `cutLine` too, within the same bytes; one oversized chunk (a long table) ends the
 * digest before it.
 */
export function capDigest(
  chunks: readonly string[],
  maxBytes: number = MAX_DIGEST_BYTES,
): { markdown: string; truncated: boolean } {
  const fit = (limit: number) => {
    let markdown = ''
    let bytes = 0
    for (const chunk of chunks) {
      const piece = `${chunk}\n\n`
      const size = utf8ByteLength(piece)
      // The last chunk's trailing blank line is trimmed, so it may end at the limit exactly.
      if (bytes + size - 1 > limit) return { markdown, cut: true }
      markdown += piece
      bytes += size
    }
    return { markdown, cut: false }
  }
  const whole = fit(maxBytes)
  if (!whole.cut) return { markdown: whole.markdown.replace(/\n+$/, '\n'), truncated: false }
  const cut = `${cutLine(maxBytes)}\n`
  // Room for the cut line after the last chunk's blank line.
  const part = fit(maxBytes - utf8ByteLength(cut) - 1)
  const markdown = utf8ByteLength(part.markdown + cut) <= maxBytes ? part.markdown + cut : ''
  return { markdown, truncated: true }
}

/** Names read before the blocks run: the folder, the hub, its attributes, the tables' columns. */
interface Names {
  folderName: string
  hub: HubRef
  attributes: Map<string, Attribute>
  columns: Map<string, Attribute[]>
}

const hubRow = (row: { id_prefix: string; title_attribute_id: string | null }): HubRef => ({
  idPrefix: row.id_prefix,
  titleAttributeId: row.title_attribute_id,
})

/** `readViewData`'s prelude: under the deadline, before the blocks (view-data.ts). */
const readNames =
  (workspaceId: string, folderId: string) =>
  async (trx: Trx, tree: { root: Block }, hubId: string): Promise<Names> => {
    const folders = await trx
      .selectFrom('folder')
      .select(['id', 'name', 'id_prefix', 'title_attribute_id'])
      .where('workspace_id', '=', workspaceId)
      .where('id', 'in', [...new Set([folderId, hubId])])
      .execute()
    const attributes = await trx
      .selectFrom('attribute')
      .selectAll()
      .where('workspace_id', '=', workspaceId)
      .where('hub_id', '=', hubId)
      .orderBy('id')
      .limit(MAX_HUB_ATTRIBUTES)
      .execute()
    const tables = new Set<string>()
    const walk = (block: Block) => {
      if (block.type === 'table') tables.add(block.config.binding.folderId)
      for (const child of block.children ?? []) walk(child)
    }
    walk(tree.root)
    // At most `MAX_VIEW_DATA_BLOCKS` tables.
    const columns = new Map<string, Attribute[]>()
    for (const id of tables) {
      columns.set(
        id,
        (await folderDefinitions(trx, workspaceId, id)).map((d) => d.attribute),
      )
    }
    const hub = folders.find((f) => f.id === hubId)
    return {
      folderName: folders.find((f) => f.id === folderId)?.name ?? '',
      hub: hub ? hubRow(hub) : { idPrefix: '', titleAttributeId: null },
      attributes: new Map(attributes.map((row) => [row.id, toAttribute(row)])),
      columns,
    }
  }

/** Relation targets the blocks didn't expand, and the hubs of every linked item. */
function wantedTargets(blocks: Record<string, BlockStatus>, attributes: Map<string, Attribute>) {
  const relations = [...attributes.values()].filter((a) => a.type === 'relation').map((a) => a.id)
  const hubs = new Set<string>()
  const ids = new Set<string>()
  for (const status of Object.values(blocks)) {
    if (status.status !== 'ok') continue
    const data = status.data
    const linked = 'linked' in data ? (data.linked ?? {}) : {}
    for (const l of Object.values(linked)) if (l.access === 'read') hubs.add(l.item.hubId)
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
        for (const target of value) if (!(target in linked)) ids.add(target)
      }
    }
  }
  return { ids: [...ids].slice(0, MAX_TARGETS), hubs }
}

/**
 * The titles of relation targets `ids` and the refs of hubs `hubs`, read as `me` in what is
 * left of the deadline, in a savepoint. A target outside the hubs `me` may read is "No access",
 * as `linked` says it (`readableHubs`, on top of row-level security). Past the deadline, or
 * when the read runs out of it, `null`: the targets then show their IDs.
 */
export async function readTargets(
  trx: Trx,
  workspaceId: string,
  me: Subject,
  wanted: { ids: readonly string[]; hubs: ReadonlySet<string> },
  deadline: number,
): Promise<{ targets: Map<string, string>; hubs: Map<string, HubRef> } | null> {
  if (wanted.ids.length === 0 && wanted.hubs.size === 0) {
    return { targets: new Map(), hubs: new Map() }
  }
  const left = Math.floor(deadline - performance.now())
  if (left <= 0) return null
  const { rows } = await sql<{ timeout: string }>`
    SELECT current_setting('statement_timeout') AS timeout
  `.execute(trx)
  const restore = () =>
    sql`SELECT set_config('statement_timeout', ${rows[0]?.timeout ?? '0'}, true)`.execute(trx)
  await sql`SAVEPOINT digest_targets`.execute(trx)
  try {
    await sql`SELECT set_config('statement_timeout', ${String(left)}, true)`.execute(trx)
    const items =
      wanted.ids.length === 0
        ? []
        : await trx
            .selectFrom('item')
            .select(['id', 'hub_id', 'seq_id', 'values'])
            .where('workspace_id', '=', workspaceId)
            .where('id', 'in', [...wanted.ids])
            .execute()
    const hubIds = [...new Set([...wanted.hubs, ...items.map((t) => t.hub_id)])]
    const readable = await readableHubs(trx, workspaceId, me, hubIds)
    const folders =
      readable.size === 0
        ? []
        : await trx
            .selectFrom('folder')
            .select(['id', 'id_prefix', 'title_attribute_id'])
            .where('workspace_id', '=', workspaceId)
            .where('id', 'in', [...readable])
            .execute()
    await sql`RELEASE SAVEPOINT digest_targets`.execute(trx)
    await restore()
    const hubs = new Map(folders.map((f) => [f.id, hubRow(f)]))
    // Links are removed with their target (D7), so one not read here is one `me` can't see.
    const targets = new Map(wanted.ids.map((id) => [id, 'No access']))
    for (const t of items) {
      const hub = hubs.get(t.hub_id)
      if (!hub) continue
      const item = { seqId: t.seq_id, values: t.values }
      targets.set(t.id, titleOf(item, hub) || keyOf(item, hub))
    }
    return { targets, hubs }
  } catch (error) {
    await sql`ROLLBACK TO SAVEPOINT digest_targets`.execute(trx)
    await restore()
    if (sqlState(error) === '57014') return null
    throw error
  }
}

/**
 * The folder's digest for `me`, in its snapshot transaction: 404 for a hidden or missing
 * folder, 409 `stale` when `version` is given and the tree moved, 422 for an unknown `tz`, 503
 * `timeout` if the deadline passes before the names are read.
 */
export async function digest(
  trx: Trx,
  workspaceId: string,
  me: Subject,
  request: DigestRequest,
  options: ViewDataOptions & { maxBytes?: number } = {},
): Promise<Digest> {
  const read = await readViewData(trx, workspaceId, me, request, {
    ...options,
    prelude: readNames(workspaceId, request.folderId),
  })
  const names = read.prelude
  const named = await readTargets(
    trx,
    workspaceId,
    me,
    wantedTargets(read.data.blocks, names.attributes),
    read.deadline,
  )
  const ctx: Context = {
    ...names,
    hubs: new Map([[read.hubId, names.hub], ...(named?.hubs ?? [])]),
    targets: named?.targets ?? new Map<string, string>(),
    tz: read.tz,
    nowMs: read.nowMs,
  }
  const { markdown, truncated } = capDigest(
    render(read.tree.root, read.data.blocks, ctx),
    options.maxBytes,
  )
  return { seq: read.data.seq, version: read.data.version, markdown, truncated }
}
