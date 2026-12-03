import type { Comment, ItemValues, RevisionEntry } from '@16bit/core'

type Value = ItemValues[string]

/** A comment in an item's activity (D99), as it is now. */
export interface CommentEntry {
  kind: 'comment'
  comment: Comment
}

/**
 * One entry of an item's history: a revision, or a comment where the activity includes them
 * (an `activity` block, D101). Activity revisions carry `kind: 'revision'` too.
 */
export type HistoryEntry = RevisionEntry | CommentEntry

// Activity revisions carry `kind: 'revision'` though RevisionEntry does not declare it.
export const isCommentEntry = (e: HistoryEntry): e is CommentEntry =>
  (e as { kind?: string }).kind === 'comment'

/** Where an entry sits in the activity: the workspace `seq` of the revision or comment. */
export const entrySeq = (e: HistoryEntry): number => (isCommentEntry(e) ? e.comment.seq : e.seq)

/** One attribute an entry changed. `before` is only set when the older value is known. */
export interface HistoryChange {
  attributeId: string
  after: Value
  before: { value: Value | undefined } | null
}

/**
 * What one revision changed, newest-first `entries` being everything loaded so far (comments
 * among them change no values and are passed over). An update's
 * patch holds only the new values, so the old value comes from the nearest older loaded entry
 * that wrote the same attribute. When the item's create is loaded and nothing before wrote it,
 * the attribute was empty. Otherwise the old value is not known and is left out, never guessed.
 * An entry whose stored patch the server could not read (`unreadable`, issue 222) changed
 * nothing shown, and an older one hides what came before it, so the old value is unknown.
 */
export function changesOf(entries: readonly HistoryEntry[], index: number): HistoryChange[] {
  const entry = entries[index]
  const patch = entry && !isCommentEntry(entry) ? entry.patch : null
  if (!patch || patch.op === 'delete') return []
  const revisions = entries.filter((e): e is RevisionEntry => !isCommentEntry(e))
  const createLoaded = revisions.some((e) => e.patch?.op === 'create')
  const older = entries.slice(index + 1).filter((e): e is RevisionEntry => !isCommentEntry(e))
  return (
    Object.entries(patch.values)
      .filter(([, after]) => patch.op !== 'create' || !isEmpty(after))
      .map(([attributeId, after]): HistoryChange => {
        if (patch.op === 'create') return { attributeId, after, before: null }
        for (const o of older) {
          if (o.patch === null) return { attributeId, after, before: null }
          if (o.patch.op === 'delete') continue
          if (Object.hasOwn(o.patch.values, attributeId)) {
            return { attributeId, after, before: { value: o.patch.values[attributeId] } }
          }
        }
        return { attributeId, after, before: createLoaded ? { value: undefined } : null }
      })
      // Clearing a value that was already empty changed nothing the reader could see.
      .filter((c) => !(c.before && isEmpty(c.before.value) && isEmpty(c.after)))
  )
}

export const isEmpty = (v: Value | undefined) =>
  v === null || v === undefined || (Array.isArray(v) && v.length === 0)

export interface EvidenceLink {
  href: string
  host: string
  /** Path, query and fragment after the host, without a lone trailing slash. */
  rest: string
}

/**
 * An evidence URL as a link: only `http` and `https`, and the host is always shown so the reader
 * sees where a link goes before following it. Anything else is null and is shown as text.
 */
export function evidenceLink(value: string): EvidenceLink | null {
  let url: URL
  try {
    url = new URL(value.trim())
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  const rest = `${url.pathname}${url.search}${url.hash}`
  return { href: url.href, host: url.host, rest: rest === '/' ? '' : rest }
}

/** The DOM ID of an entry, so "follows change N" can point at it. */
export const changeAnchor = (seq: number) => `change-${String(seq)}`
