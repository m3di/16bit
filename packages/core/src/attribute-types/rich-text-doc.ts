import { z } from 'zod'
import { idSchema } from '../ids.ts'
import { hasNul, NUL_MESSAGE } from '../nul.ts'

// The closed node set for rich text values (D44). The shape is ProseMirror JSON, so the
// Tiptap editor (docs/ARCHITECTURE.md) reads and writes it directly once it is limited to
// these nodes and marks and their listed attributes. Anything else is refused, including
// extra attributes such as a link's `target`, `rel` or `class`. It matches the set the
// shared RichTextEditor and RichTextView were built for (#48).

/** UTF-8 bytes of the value's JSON. Long-form text belongs in a document attribute (M2). */
export const RICH_TEXT_MAX_BYTES = 65_536
/**
 * Node nesting, counting `doc` as 1 and not counting inline nodes. A list and its item take
 * two levels each, so this allows lists six deep, as the editor does.
 */
export const RICH_TEXT_MAX_DEPTH = 14
/** Item titles are the page's h1 and h2, so headings inside a value start at 3 (#48). */
export const RICH_TEXT_HEADING_LEVELS = [3, 4] as const
export const RICH_TEXT_LINK_PROTOCOLS = ['http:', 'https:', 'mailto:'] as const

export type RichTextMark =
  { type: 'bold' | 'italic' | 'code' } | { type: 'link'; attrs: { href: string } }

export interface RichTextText {
  type: 'text'
  /** Never empty. */
  text: string
  /** Each mark type at most once. */
  marks?: RichTextMark[]
}
export interface RichTextHardBreak {
  type: 'hardBreak'
}
export type RichTextInline = RichTextText | RichTextHardBreak
/**
 * A mention of a principal (M6, Q5). Inline, and allowed in comment bodies only, never in a
 * rich text attribute's value. Only the ID is stored: readers show the principal's name now.
 */
export interface RichTextMention {
  type: 'mention'
  attrs: { id: string }
}
/** The inline nodes of a comment body: rich text's, plus mentions. */
export type CommentInline = RichTextInline | RichTextMention

// The block types take the inline node type `I`: `RichTextInline` for attribute values, and
// `CommentInline` for comment bodies (comment.ts).

export interface RichTextParagraph<I = RichTextInline> {
  type: 'paragraph'
  content?: I[]
}
export interface RichTextHeading<I = RichTextInline> {
  type: 'heading'
  attrs: { level: (typeof RICH_TEXT_HEADING_LEVELS)[number] }
  content?: I[]
}
export interface RichTextListItem<I = RichTextInline> {
  type: 'listItem'
  /** Starts with a paragraph, as ProseMirror's list schema requires. */
  content: [
    RichTextParagraph<I>,
    ...(RichTextParagraph<I> | RichTextBulletList<I> | RichTextOrderedList<I>)[],
  ]
}
export interface RichTextBulletList<I = RichTextInline> {
  type: 'bulletList'
  content: RichTextListItem<I>[]
}
export interface RichTextOrderedList<I = RichTextInline> {
  type: 'orderedList'
  attrs?: { start: number }
  content: RichTextListItem<I>[]
}
export interface RichTextCodeBlock {
  type: 'codeBlock'
  /** Plain text only: no marks, no hard breaks (newlines are kept in the text). */
  content?: { type: 'text'; text: string }[]
}
export type RichTextBlock<I = RichTextInline> =
  | RichTextParagraph<I>
  | RichTextHeading<I>
  | RichTextBulletList<I>
  | RichTextOrderedList<I>
  | RichTextCodeBlock

export interface RichTextDoc<I = RichTextInline> {
  type: 'doc'
  /** An empty list, or only blocks without text, is an empty value. */
  content: RichTextBlock<I>[]
}

export const RICH_TEXT_BLOCK_TYPES = [
  'paragraph',
  'heading',
  'bulletList',
  'orderedList',
  'codeBlock',
] as const
export const RICH_TEXT_MARK_TYPES = ['bold', 'italic', 'code', 'link'] as const

// Validation. Hand-written rather than a recursive Zod union: it stops at the depth cap before
// recursing further, and names the exact path of the first problem.

class Invalid extends Error {
  readonly path: (string | number)[]
  constructor(path: (string | number)[], message: string) {
    super(message)
    this.path = path
  }
}

type Path = (string | number)[]

/** What a document may hold, and how big it may be. */
export interface RichTextLimits {
  /** UTF-8 bytes of the document's JSON. */
  maxBytes: number
  /** Node nesting, counted as for `RICH_TEXT_MAX_DEPTH`. */
  maxDepth: number
  /** Whether `mention` nodes are allowed (comment bodies only). */
  mentions: boolean
}

/** A rich text attribute's value (D44). */
export const RICH_TEXT_LIMITS: RichTextLimits = {
  maxBytes: RICH_TEXT_MAX_BYTES,
  maxDepth: RICH_TEXT_MAX_DEPTH,
  mentions: false,
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

function keysOnly(node: Record<string, unknown>, allowed: readonly string[], path: Path) {
  for (const key of Object.keys(node)) {
    if (!allowed.includes(key)) throw new Invalid([...path, key], `Unknown key "${key}"`)
  }
}

function list(node: Record<string, unknown>, key: string, path: Path, required: boolean) {
  const value = node[key]
  if (value === undefined && !required) return []
  if (!Array.isArray(value)) throw new Invalid([...path, key], 'Expected an array')
  if (required && value.length === 0) throw new Invalid([...path, key], 'Must not be empty')
  return value as unknown[]
}

function attrs(node: Record<string, unknown>, path: Path, required: boolean) {
  const value = node.attrs
  if (value === undefined && !required) return undefined
  if (!isRecord(value)) throw new Invalid([...path, 'attrs'], 'Expected an object')
  return value
}

function isLinkHref(href: unknown): href is string {
  if (typeof href !== 'string' || href.length > 2048 || hasNul(href)) return false
  try {
    return (RICH_TEXT_LINK_PROTOCOLS as readonly string[]).includes(new URL(href).protocol)
  } catch {
    return false
  }
}

function checkMark(mark: unknown, path: Path): string {
  if (!isRecord(mark)) throw new Invalid(path, 'Expected a mark')
  const { type } = mark
  if (!(RICH_TEXT_MARK_TYPES as readonly unknown[]).includes(type)) {
    throw new Invalid([...path, 'type'], `Unknown mark "${String(type)}"`)
  }
  if (type === 'link') {
    keysOnly(mark, ['type', 'attrs'], path)
    const a = attrs(mark, path, true)
    keysOnly(a ?? {}, ['href'], [...path, 'attrs'])
    if (!isLinkHref(a?.href)) {
      throw new Invalid([...path, 'attrs', 'href'], 'Links must be http, https or mailto URLs')
    }
  } else {
    keysOnly(mark, ['type'], path)
  }
  return type as string
}

function checkText(node: Record<string, unknown>, path: Path, marksAllowed: boolean) {
  keysOnly(node, marksAllowed ? ['type', 'text', 'marks'] : ['type', 'text'], path)
  if (typeof node.text !== 'string' || node.text === '') {
    throw new Invalid([...path, 'text'], 'Expected a non-empty string')
  }
  if (hasNul(node.text)) throw new Invalid([...path, 'text'], NUL_MESSAGE)
  const seen = new Set<string>()
  for (const [i, mark] of list(node, 'marks', path, false).entries()) {
    const type = checkMark(mark, [...path, 'marks', i])
    if (seen.has(type)) throw new Invalid([...path, 'marks', i], `Mark "${type}" is repeated`)
    seen.add(type)
  }
}

function checkInline(node: unknown, path: Path, limits: RichTextLimits) {
  if (!isRecord(node)) throw new Invalid(path, 'Expected a node')
  if (node.type === 'text') {
    checkText(node, path, true)
    return
  }
  if (node.type === 'hardBreak') {
    keysOnly(node, ['type'], path)
    return
  }
  if (node.type === 'mention' && limits.mentions) {
    keysOnly(node, ['type', 'attrs'], path)
    const a = attrs(node, path, true) ?? {}
    keysOnly(a, ['id'], [...path, 'attrs'])
    if (!idSchema.safeParse(a.id).success) {
      throw new Invalid([...path, 'attrs', 'id'], 'Expected a principal ID')
    }
    return
  }
  throw new Invalid([...path, 'type'], `"${String(node.type)}" is not allowed inline`)
}

function checkBlocks(nodes: unknown[], path: Path, depth: number, limits: RichTextLimits) {
  for (const [i, node] of nodes.entries()) checkBlock(node, [...path, i], depth, limits)
}

const LIST_ITEM_CHILDREN: readonly unknown[] = ['paragraph', 'bulletList', 'orderedList']

function checkListItems(nodes: unknown[], path: Path, depth: number, limits: RichTextLimits) {
  if (depth > limits.maxDepth) throw new Invalid(path, 'Nested too deeply')
  for (const [i, node] of nodes.entries()) {
    const itemPath = [...path, i]
    if (!isRecord(node) || node.type !== 'listItem') {
      throw new Invalid(itemPath, 'Lists hold listItem nodes only')
    }
    keysOnly(node, ['type', 'content'], itemPath)
    const children = list(node, 'content', itemPath, true)
    for (const [j, child] of children.entries()) {
      const childPath = [...itemPath, 'content', j]
      const type = isRecord(child) ? child.type : undefined
      if (j === 0 ? type !== 'paragraph' : !LIST_ITEM_CHILDREN.includes(type)) {
        throw new Invalid(
          childPath,
          j === 0
            ? 'A list item starts with a paragraph'
            : 'A list item holds paragraphs and lists only',
        )
      }
      checkBlock(child, childPath, depth + 1, limits)
    }
  }
}

function checkBlock(node: unknown, path: Path, depth: number, limits: RichTextLimits): void {
  if (depth > limits.maxDepth) throw new Invalid(path, 'Nested too deeply')
  if (!isRecord(node)) throw new Invalid(path, 'Expected a node')
  const content = [...path, 'content']
  switch (node.type) {
    case 'paragraph':
      keysOnly(node, ['type', 'content'], path)
      for (const [i, child] of list(node, 'content', path, false).entries()) {
        checkInline(child, [...content, i], limits)
      }
      return
    case 'heading': {
      keysOnly(node, ['type', 'attrs', 'content'], path)
      const a = attrs(node, path, true) ?? {}
      keysOnly(a, ['level'], [...path, 'attrs'])
      if (!(RICH_TEXT_HEADING_LEVELS as readonly unknown[]).includes(a.level)) {
        throw new Invalid([...path, 'attrs', 'level'], 'Heading level must be 3 or 4')
      }
      for (const [i, child] of list(node, 'content', path, false).entries()) {
        checkInline(child, [...content, i], limits)
      }
      return
    }
    case 'bulletList':
      keysOnly(node, ['type', 'content'], path)
      checkListItems(list(node, 'content', path, true), content, depth + 1, limits)
      return
    case 'orderedList': {
      keysOnly(node, ['type', 'attrs', 'content'], path)
      const a = attrs(node, path, false)
      if (a) {
        keysOnly(a, ['start'], [...path, 'attrs'])
        if (!Number.isSafeInteger(a.start) || (a.start as number) < 1) {
          throw new Invalid([...path, 'attrs', 'start'], 'Expected a positive integer')
        }
      }
      checkListItems(list(node, 'content', path, true), content, depth + 1, limits)
      return
    }
    case 'codeBlock': {
      keysOnly(node, ['type', 'content'], path)
      for (const [i, child] of list(node, 'content', path, false).entries()) {
        if (!isRecord(child) || child.type !== 'text') {
          throw new Invalid([...content, i], 'Code blocks hold text only')
        }
        checkText(child, [...content, i], false)
      }
      return
    }
    default:
      throw new Invalid([...path, 'type'], `"${String(node.type)}" is not an allowed block`)
  }
}

/** UTF-8 length without TextEncoder, so this stays free of runtime APIs. */
function utf8Length(text: string): number {
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      bytes += 4
      i++
    } else bytes += 3
  }
  return bytes
}

function checkDoc(value: unknown, limits: RichTextLimits) {
  if (!isRecord(value) || value.type !== 'doc') throw new Invalid([], 'Expected a doc node')
  keysOnly(value, ['type', 'content'], [])
  // Required, but may be empty: `{ type: 'doc', content: [] }` is the empty value.
  if (!Array.isArray(value.content)) throw new Invalid(['content'], 'Expected an array')
  checkBlocks(value.content as unknown[], ['content'], 2, limits)
  // After the walk, so the depth cap bounds what is serialised.
  if (utf8Length(JSON.stringify(value)) > limits.maxBytes) {
    throw new Invalid([], `Rich text is limited to ${String(limits.maxBytes)} bytes of JSON`)
  }
}

/**
 * A schema for documents in the closed node set within `limits`. `richTextDocSchema` is the
 * attribute value's; comment.ts builds the comment body's, with mentions.
 */
export function richTextSchemaWith<I = RichTextInline>(
  limits: RichTextLimits,
  /** A further check of a well-formed document: a message, or null when it passes. */
  also?: (doc: RichTextDoc<I>) => string | null,
) {
  return z.custom<RichTextDoc<I>>().superRefine((value, ctx) => {
    try {
      checkDoc(value, limits)
    } catch (error) {
      if (!(error instanceof Invalid)) throw error
      const where = error.path.length > 0 ? ` at ${error.path.join('.')}` : ''
      ctx.addIssue({ code: 'custom', message: `${error.message}${where}`, path: error.path })
      return
    }
    const message = also?.(value)
    if (message) ctx.addIssue({ code: 'custom', message, path: [] })
  })
}

/**
 * A rich text document in the closed node set, within the size and depth caps. A `mention`
 * node is refused: mentions belong to comment bodies only (M6, Q5).
 */
export const richTextDocSchema = richTextSchemaWith(RICH_TEXT_LIMITS)

// Renderings. Both expect a validated document: an attribute value or a comment body.

/** A mention as an agent reads and writes it (M6, Q11): `<@principal-id>`. */
export const mentionText = (id: string): string => `<@${id}>`

const inlineText = (nodes: readonly CommentInline[] | undefined) =>
  (nodes ?? [])
    .map((n) => {
      if (n.type === 'text') return n.text
      return n.type === 'mention' ? mentionText(n.attrs.id) : '\n'
    })
    .join('')

function blockLines(block: RichTextBlock<CommentInline>): string[] {
  switch (block.type) {
    case 'paragraph':
    case 'heading':
      return [inlineText(block.content)]
    case 'codeBlock':
      return [(block.content ?? []).map((n) => n.text).join('')]
    case 'bulletList':
    case 'orderedList':
      return block.content.flatMap((item) => item.content.flatMap(blockLines))
  }
}

/**
 * The document's text without markup, one line per block. Used for the index projection, and
 * for a comment's `body_text` (mentions as `<@id>`).
 */
export function richTextPlainText(doc: RichTextDoc<CommentInline>): string {
  return doc.content.flatMap(blockLines).join('\n')
}

const MARK_WRAP: Record<'bold' | 'italic', string> = { bold: '**', italic: '*' }

/** Backslash-escapes the characters that could start Markdown links, emphasis, code or HTML. */
const escapeMarkdown = (text: string) => text.replace(/[\\`*_[\]<>]/g, '\\$&')

/** The longest run of backticks in the text, so a fence or code span can be made longer. */
const longestBacktickRun = (text: string) =>
  Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length))

/** A code span that holds any text: backslashes do not escape inside one, so lengthen the fence. */
function codeSpan(text: string): string {
  const fence = '`'.repeat(longestBacktickRun(text) + 1)
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : ''
  return `${fence}${pad}${text}${pad}${fence}`
}

/** A link destination in angle brackets, with the characters that could end it encoded. */
const linkDestination = (href: string) =>
  `<${href.replace(/[\s<>\\]/g, (c) => encodeURIComponent(c))}>`

function markdownInline(nodes: readonly CommentInline[] | undefined): string {
  return (nodes ?? [])
    .map((node) => {
      if (node.type === 'hardBreak') return '  \n'
      // Not escaped: `<@` and ID characters are neither a link nor HTML in Markdown.
      if (node.type === 'mention') return mentionText(node.attrs.id)
      const marks = node.marks ?? []
      // Text is escaped so it can never produce a link that skips the href allowlist.
      let text = marks.some((m) => m.type === 'code')
        ? codeSpan(node.text)
        : escapeMarkdown(node.text)
      let href: string | undefined
      for (const mark of marks) {
        if (mark.type === 'link') href = mark.attrs.href
        else if (mark.type !== 'code')
          text = `${MARK_WRAP[mark.type]}${text}${MARK_WRAP[mark.type]}`
      }
      return href === undefined ? text : `[${text}](${linkDestination(href)})`
    })
    .join('')
}

const indent = (lines: string[], prefix: string, rest: string) =>
  lines.map((line, i) => (line === '' ? line : `${i === 0 ? prefix : rest}${line}`))

/**
 * Backslash-escapes a marker at the start of a paragraph's line that Markdown would read as a
 * heading, a list item, a thematic break, a setext underline or a code fence (`#`, `-`, `+`,
 * `=`, `~~~`, `1.`, `1)`), so a paragraph renders as the paragraph it is. `*`, `>` and the
 * backtick are escaped everywhere already.
 */
const escapeLineStart = (line: string) =>
  line.replace(/^( {0,3})([#\-+=~])/, '$1\\$2').replace(/^( {0,3}\d{1,9})([.)])/, '$1\\$2')

function markdownBlock(block: RichTextBlock<CommentInline>): string[] {
  switch (block.type) {
    case 'paragraph':
      return [markdownInline(block.content).split('\n').map(escapeLineStart).join('\n')]
    case 'heading':
      return [`${'#'.repeat(block.attrs.level)} ${markdownInline(block.content)}`]
    case 'codeBlock': {
      const code = (block.content ?? []).map((n) => n.text).join('')
      // Longer than any backtick run inside, so the code cannot close the fence early.
      const fence = '`'.repeat(Math.max(3, longestBacktickRun(code) + 1))
      return [fence, code, fence]
    }
    case 'bulletList':
    case 'orderedList': {
      const start = block.type === 'orderedList' ? (block.attrs?.start ?? 1) : 1
      return block.content.flatMap((item, i) => {
        const marker = block.type === 'orderedList' ? `${String(start + i)}. ` : '- '
        const lines = markdownBlocks(item.content).filter((line) => line !== '')
        return indent(lines, marker, ' '.repeat(marker.length))
      })
    }
  }
}

function markdownBlocks(blocks: readonly RichTextBlock<CommentInline>[]): string[] {
  return blocks.flatMap((block, i) => (i === 0 ? [] : ['']).concat(markdownBlock(block)))
}

/** The document as Markdown, the plain-text agent form. Mentions are written `<@id>`. */
export function richTextToMarkdown(doc: RichTextDoc<CommentInline>): string {
  return markdownBlocks(doc.content).join('\n')
}
