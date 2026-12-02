import {
  REACTION_KINDS,
  type Comment,
  type CommentReaction,
  type PrincipalRef,
  type ReactionKind,
} from '@16bit/core'
import { isPrincipalId } from './rich-text.ts'
import type { Actor, UnknownActor } from './value-types.ts'

// Logic behind the comment components (M6-05): naming principals from a response's
// `principals` (D106), reaction pills (D98), mention suggestions (D97) and comment dates.

export { REACTION_KINDS, type ReactionKind }

/** A principal as the comment components show it: named, or by short ID when not named. */
export type CommentActor = Actor | UnknownActor

/** The visible name of each reaction kind, as in the task mockup. */
export const REACTION_LABELS: Record<ReactionKind, string> = { agree: 'Agree', seen: 'Seen' }

/** A principal ref as an actor. Core calls people `user`; the components call them `person`. */
export const refActor = (ref: PrincipalRef): Actor => ({
  id: ref.id,
  name: ref.name,
  kind: ref.kind === 'agent' ? 'agent' : 'person',
})

/**
 * Looks principals up by ID in a response's `principals` (D106). An ID the response does not
 * name is unknown: the components show its short ID, never an invented name.
 */
export function principalLookup(refs: readonly PrincipalRef[]): (id: string) => CommentActor {
  const byId = new Map(refs.map((r) => [r.id, refActor(r)]))
  return (id) => byId.get(id) ?? { id, kind: 'unknown' }
}

/** "Agree, 2 reactions": the accessible name of a reaction pill. */
export function reactionLabel(kind: ReactionKind, count: number): string {
  return `${REACTION_LABELS[kind]}, ${String(count)} ${count === 1 ? 'reaction' : 'reactions'}`
}

export interface ReactionPillData {
  kind: ReactionKind
  count: number
  /** The reader reacted with this kind, so pressing the pill takes it back. */
  pressed: boolean
}

/** The pills a comment shows, in `REACTION_KINDS` order; kinds nobody chose are left out. */
export function reactionPills(
  reactions: readonly CommentReaction[],
  me: string | null | undefined,
): ReactionPillData[] {
  const pills: ReactionPillData[] = []
  for (const kind of REACTION_KINDS) {
    const by = reactions.find((r) => r.kind === kind)?.by ?? []
    if (by.length) pills.push({ kind, count: by.length, pressed: !!me && by.includes(me) })
  }
  return pills
}

/**
 * The kinds the "React" control offers: those with no pill yet (Q6). A kind that already has
 * a pill is added by pressing the pill.
 */
export function kindsToOffer(reactions: readonly CommentReaction[]): ReactionKind[] {
  return REACTION_KINDS.filter((kind) => !reactions.some((r) => r.kind === kind && r.by.length))
}

/** A tombstone's text: who deleted it, named when it was not the author (moderation, D94). */
export function tombstoneText(comment: Comment, name: (id: string) => string): string {
  const by = comment.deletedBy
  return by && by !== comment.author
    ? `This comment was deleted by ${name(by)}.`
    : 'This comment was deleted.'
}

const sameDay = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() &&
  a.getMonth() === b.getMonth() &&
  a.getDate() === b.getDate()

const monthDay = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric' })
const monthDayYear = new Intl.DateTimeFormat('en', {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
})
const full = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' })

/**
 * A comment's date as the mockup shows it, in the reader's time zone: "Today", "Yesterday",
 * "Nov 13" this year, "Nov 13, 2025" before. `title` is the full date and time.
 */
export function commentDate(iso: string, now: Date = new Date()): { text: string; title: string } {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return { text: iso, title: iso }
  const yesterday = new Date(now)
  yesterday.setDate(now.getDate() - 1)
  const text = sameDay(date, now)
    ? 'Today'
    : sameDay(date, yesterday)
      ? 'Yesterday'
      : date.getFullYear() === now.getFullYear()
        ? monthDay.format(date)
        : monthDayYear.format(date)
  return { text, title: full.format(date) }
}

/** One row of the `@` picker: a principal to mention, or a typed ID nobody here is known by. */
export type MentionOption = Actor | UnknownActor

/** At most this many rows in the `@` picker. */
export const MAX_MENTION_OPTIONS = 8

/**
 * The `@` picker's rows for a query (D97, Q5): candidates whose name or ID starts with it
 * first, then those containing it, each group by name; case is ignored. When nobody matches
 * and the query is a principal ID, it is offered as itself, because an agent's typed ID works
 * whether or not the picker knows the agent (ROLES keeps a hub's agent list for hub admins).
 */
export function mentionOptions(
  candidates: readonly Actor[],
  query: string,
  limit: number = MAX_MENTION_OPTIONS,
): MentionOption[] {
  const q = query.trim().toLowerCase()
  const seen = new Set<string>()
  const starts: Actor[] = []
  const contains: Actor[] = []
  for (const c of candidates) {
    if (seen.has(c.id)) continue
    seen.add(c.id)
    const name = c.name.toLowerCase()
    const id = c.id.toLowerCase()
    if (name.startsWith(q) || id.startsWith(q)) starts.push(c)
    else if (name.includes(q) || id.includes(q)) contains.push(c)
  }
  const byName = (a: Actor, b: Actor) => a.name.localeCompare(b.name)
  const out: MentionOption[] = [...starts.sort(byName), ...contains.sort(byName)]
  const typed = query.trim()
  if (!out.length && isPrincipalId(typed)) return [{ id: typed, kind: 'unknown' }]
  return out.slice(0, limit)
}

/** What a key does in the open `@` picker: move the active row, or mention it. */
export type PickerMove = { kind: 'move'; active: number } | { kind: 'choose' }

/**
 * The `@` picker's keys (D97): Up and Down move the active row and wrap, Enter and Tab mention
 * it. Other keys, and every key while there are no rows, stay with the editor. Escape belongs to
 * the suggestion plugin, which closes the picker.
 */
export function pickerKey(active: number, count: number, key: string): PickerMove | null {
  if (!count) return null
  if (key === 'ArrowDown') return { kind: 'move', active: (active + 1) % count }
  if (key === 'ArrowUp') return { kind: 'move', active: (active + count - 1) % count }
  if (key === 'Enter' || key === 'Tab') return { kind: 'choose' }
  return null
}
