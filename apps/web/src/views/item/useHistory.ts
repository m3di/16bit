import {
  activityPageSchema,
  DEFAULT_PAGE_LIMIT,
  type ActivityKind,
  type ActivityPage,
  type PrincipalRef,
} from '@16bit/core'
import { ref } from 'vue'
import { asRequestError, getJson, type ApiRequestError, type Fetch } from '../../api/client.ts'
import type { Load } from '../home/useDashboard.ts'
import { entrySeq, isCommentEntry, type HistoryEntry } from './history.ts'

export interface HistoryList {
  /** Newest first. */
  entries: HistoryEntry[]
  nextCursor: string | null
  /** A "Show older" request is running. */
  more: boolean
  moreError: ApiRequestError | null
  /** Newer changes could not be read after the item changed. */
  refreshError: ApiRequestError | null
}

/** The entries of an activity page of the kinds asked for (a revision is a RevisionEntry). */
function entriesOf(
  page: ActivityPage,
  include: readonly ActivityKind[],
): { items: HistoryEntry[]; nextCursor: string | null } {
  const comments = include.includes('comments')
  const items = page.items.filter((e) => e.kind === 'revision' || comments)
  return { items, nextCursor: page.nextCursor }
}

/**
 * An item's history from its activity (`GET /items/:itemId/activity?include=revisions`, D99),
 * newest first, page by page. Comments have their own section on the item page, so only
 * revisions are asked for there; an `activity` block (D101) passes its own `include`. The
 * page's `principals` (D106) go to `onPrincipals`, so agents and removed members who changed
 * the item are named. `refresh` reads the first page again after the item changed and puts the
 * new entries on top.
 *
 * `version` is the item's version as the page shows it. `catchUp` refreshes when the history is
 * behind it, and runs after every first read too, so a change written while that read was on
 * its way is not missed.
 */
export function useHistory(
  workspaceId: string,
  itemId: string,
  fetchFn: Fetch = (...args) => fetch(...args),
  version: () => number | null = () => null,
  onPrincipals: (refs: readonly PrincipalRef[]) => void = () => undefined,
  include: readonly ActivityKind[] = ['revisions'],
) {
  const list = ref<Load<HistoryList>>({ state: 'loading' })
  const path = (cursor: string | null) => {
    const query = new URLSearchParams({
      limit: String(DEFAULT_PAGE_LIMIT),
      include: include.join(','),
    })
    if (cursor) query.set('cursor', cursor)
    return `/v1/workspaces/${encodeURIComponent(workspaceId)}/items/${encodeURIComponent(itemId)}/activity?${query.toString()}`
  }
  async function read(cursor: string | null) {
    const page = await getJson(path(cursor), activityPageSchema, fetchFn)
    onPrincipals(page.principals)
    return entriesOf(page, include)
  }
  let generation = 0
  let refreshing: Promise<void> | null = null
  /** Another refresh was asked for while one ran. */
  let again = false
  const takeAgain = () => {
    const asked = again
    again = false
    return asked
  }

  async function load() {
    const gen = ++generation
    list.value = { state: 'loading' }
    try {
      const page = await read(null)
      if (gen !== generation) return
      list.value = {
        state: 'ready',
        data: {
          entries: page.items,
          nextCursor: page.nextCursor,
          more: false,
          moreError: null,
          refreshError: null,
        },
      }
    } catch (thrown) {
      if (gen === generation) list.value = { state: 'error', error: asRequestError(thrown) }
      return
    }
    await catchUp()
  }

  async function loadMore() {
    const gen = generation
    const current = list.value
    if (current.state !== 'ready' || !current.data.nextCursor || current.data.more) return
    const data = current.data
    data.more = true
    data.moreError = null
    try {
      const page = await read(data.nextCursor)
      if (gen !== generation) return
      const known = new Set(data.entries.map(entrySeq))
      data.entries.push(...page.items.filter((e) => !known.has(entrySeq(e))))
      data.nextCursor = page.nextCursor
    } catch (thrown) {
      if (gen === generation) data.moreError = asRequestError(thrown)
    } finally {
      if (gen === generation) data.more = false
    }
  }

  /** The newest version the history holds, or null before it is loaded. */
  function newestVersion(): number | null {
    if (list.value.state !== 'ready') return null
    for (const e of list.value.data.entries) if (!isCommentEntry(e)) return e.version
    return 0
  }

  async function readNewer() {
    const gen = generation
    const current = list.value
    if (current.state !== 'ready') return
    const data = current.data
    try {
      const page = await read(null)
      if (gen !== generation) return
      data.refreshError = null
      const first = data.entries[0]
      const newest = first ? entrySeq(first) : 0
      const fresh = page.items.filter((e) => entrySeq(e) > newest)
      if (fresh.length === page.items.length && page.nextCursor) {
        // More changes than one page since the last read: start again from this page. A "Show
        // older" on its way holds the old cursor and would leave a gap, so it is dropped.
        generation++
        data.more = false
        data.entries = page.items
        data.nextCursor = page.nextCursor
        data.moreError = null
      } else {
        data.entries.unshift(...fresh)
      }
    } catch (thrown) {
      if (gen === generation) data.refreshError = asRequestError(thrown)
    }
  }

  /**
   * Reads changes newer than those shown. Calls while one runs are joined into one more read
   * after it, so the last change is never missed.
   */
  async function refresh() {
    if (list.value.state !== 'ready') return
    if (refreshing) {
      again = true
      return refreshing
    }
    refreshing = (async () => {
      again = false
      do await readNewer()
      while (takeAgain())
    })()
    try {
      await refreshing
    } finally {
      refreshing = null
    }
  }

  /** Refreshes when the item is at a newer version than the history holds. */
  async function catchUp() {
    const current = version()
    const newest = newestVersion()
    if (current !== null && newest !== null && current > newest) await refresh()
  }

  return { list, load, loadMore, refresh, catchUp, newestVersion }
}
