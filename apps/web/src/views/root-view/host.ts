import type { HubDescription, Item, ItemValues, PrincipalRef } from '@16bit/core'
import { inject, provide, type InjectionKey } from 'vue'
import type { RouteLocationRaw } from 'vue-router'
import type { Fetch } from '../../api/client.ts'
import type { WorkspaceStore } from '../../sync/store.ts'
import type { Actor } from '../../ui/index.ts'
import type { CommentAccess } from '../item/useComments.ts'

/**
 * What `comments` and `activity` blocks (D101) need to write and page like the item page does
 * (the activity block uses its `workspaceId`, `fetchFn` and `remember` for "Show older"):
 * the store the view data feeds comments into, the reader's comment rights, and names (D106).
 */
export interface CommentHost {
  workspaceId: string
  store: WorkspaceStore
  fetchFn: Fetch
  hubId: () => string
  /** What the reader may do with comments here; `null` until known. */
  access: () => CommentAccess | null
  /** Every principal the page can name. */
  principals: () => readonly PrincipalRef[]
  remember: (refs: readonly PrincipalRef[]) => void
  isNamed: (id: string) => boolean
  /** A principal's name, or its short ID when the page cannot name it. */
  name: (id: string) => string
  /** Who the `@` picker offers. */
  candidates: () => readonly Actor[]
}

/**
 * What data blocks need from the page that shows the view: the hub, the store's copy of each
 * item (so rows update in place, D60), where an item opens, and "New item" (D77).
 */
export interface ViewHost {
  description: () => HubDescription | null
  /** The item as the store shows it now; `undefined` once it is gone. */
  current: (item: Item) => Item | undefined
  /** Where an item opens: the same page with its panel (`?item=`). */
  itemLink: (item: Item) => RouteLocationRaw
  /** "New item" is offered: the reader has `item.write` here and the folder holds items. */
  canCreate: (folderId: string) => boolean
  /** Opens the new-item form for `folderId`, with these values already filled in. */
  create: (folderId: string, values: ItemValues) => void
  /** The reader's principal ID in this workspace, for `$me` presets. */
  me: () => string | null
  /**
   * The zone the view data was asked in (D81), so rows group as the server's groups do;
   * `undefined` is UTC. Without it, the reader's browser zone, as view data asks by default.
   */
  timeZone?: () => string | undefined
  /**
   * Comment writes and "Show more" for `comments` and `activity` blocks. Without it (the
   * composer's preview) they show their data read-only.
   */
  comments?: CommentHost
}

const key: InjectionKey<ViewHost> = Symbol('view host')

export const provideViewHost = (host: ViewHost) => {
  provide(key, host)
}

const none: ViewHost = {
  description: () => null,
  current: (item) => item,
  itemLink: (item) => ({ query: { item: item.id } }),
  canCreate: () => false,
  create: () => undefined,
  me: () => null,
}

export const useViewHost = (): ViewHost => inject(key, none)
