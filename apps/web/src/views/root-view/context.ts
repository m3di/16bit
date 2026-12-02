import type { Block } from '@16bit/core'
import { inject, provide, type InjectionKey } from 'vue'
import type { BlockLoad } from './useRootView.ts'

/** What blocks read from the page around them. */
export interface RootViewContext {
  /** A data block's data; `undefined` before the page asked for it. */
  load(blockId: string): BlockLoad | undefined
  /** A name for a data block that has no title of its own: its label, else its folder's name. */
  nameOf(block: Block): string
  /** A data block the composer's preview has no data for until the view is saved. */
  unsaved?(blockId: string): boolean
  /** How many levels the whole outline sits below a normal page's: 1 in the composer's preview,
   * whose page title is an h2 under the settings page's h1. */
  headingOffset?: number
}

const key: InjectionKey<RootViewContext> = Symbol('root view')

export const provideRootView = (context: RootViewContext) => {
  provide(key, context)
}

const none: RootViewContext = { load: () => undefined, nameOf: () => 'Items' }

export const useRootViewContext = (): RootViewContext => inject(key, none)
