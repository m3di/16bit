// @vitest-environment happy-dom
import { defaultViewTree, type ViewData } from '@16bit/core'
import type { VueWrapper } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'
import { ApiRequestError } from '../../api/client.ts'
import { flush, mountIn, squeeze } from '../../test/mount.ts'
import { fakeApi as fakeFetch, json } from '../hub/fixtures.test-utils.ts'
import type { RawView, ViewSource, ViewWrites } from '../root-view/source.ts'
import { description, HUB, WS } from './fixtures.test-utils.ts'
import RootViewsSection from './RootViewsSection.vue'
import { useHubAccess } from './useHubAccess.ts'

// The composer in the browser build: the outline, adding a block from the allowed types, Save
// with the version, and a 422's errors shown on the field at their path.

const button = (view: VueWrapper, text: string) => {
  const b = view.findAll('button').find((n) => squeeze(n.text()) === text)
  if (!b) throw new Error(`no button "${text}"`)
  return b
}
/** The text of the field whose label reads `label`: the label's wrapper. */
const field = (view: VueWrapper, label: string) => {
  const l = view.findAll('label').find((n) => squeeze(n.text()) === label)
  const wrapper = l?.element.parentElement
  if (!wrapper) throw new Error(`no field "${label}"`)
  return squeeze(wrapper.textContent)
}
/** The block-type select of the composer's Add control. */
const addSelect = (view: VueWrapper) => view.get('[data-composer-add] select')

const stored = (version: number, tree: unknown): RawView => ({
  folderId: 'backlog',
  hubId: HUB,
  stored: version > 0,
  version,
  tree,
  updatedAt: null,
  updatedBy: null,
  seq: 1,
})

async function open(put: ViewWrites['put']) {
  const puts: unknown[][] = []
  const api: ViewSource & ViewWrites = {
    view: () => Promise.resolve(stored(0, defaultViewTree('backlog', { viewsOnly: false }))),
    data: () =>
      Promise.resolve<ViewData>({
        folderId: 'backlog',
        version: 0,
        seq: 1,
        blocks: { table: { status: 'ok', data: { kind: 'items', items: [], total: 0 } } },
      }),
    put: (...args) => {
      puts.push(args)
      return put(...args)
    },
    reset: () => Promise.resolve(),
  }
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: { render: () => null } },
      {
        path: '/w/:workspaceId/hubs/:hubId/:folderId?',
        name: 'hub',
        component: { render: () => null },
      },
      {
        path: '/w/:workspaceId/hubs/:hubId/settings/views',
        name: 'hub-settings-views',
        component: { render: () => null },
      },
    ],
  })
  await router.push(`/w/${WS}/hubs/${HUB}/settings/views?folder=backlog`)
  const access = useHubAccess(
    WS,
    HUB,
    fakeFetch(() => json({ items: [], nextCursor: null })).fetchFn,
  )
  const view = mountIn(
    RootViewsSection,
    { description: description(), manages: true, access, api, me: 'p-sara' },
    [router],
  )
  await flush()
  await flush()
  return { view, puts }
}

describe('the root view composer', () => {
  it('outlines the default view, adds a list, previews it unsaved, and saves at version 0', async () => {
    const { view, puts } = await open((_, __, tree) => Promise.resolve(stored(1, tree)))
    const outline = view.get('[data-composer-outline]')
    expect(squeeze(outline.text())).toContain('Page')
    expect(squeeze(outline.text())).toContain('Table: Backlog')
    // The page is selected: it may hold a list.
    const select = addSelect(view)
    const offered = select.findAll('option').map((o) => (o.element as HTMLOptionElement).value)
    expect(offered).toEqual([
      'section',
      'columns',
      'heading',
      'text',
      'table',
      'list',
      'board',
      'number',
      'chart',
      'fields',
      'document',
      'comments',
      'activity',
    ])
    await select.setValue('list')
    await button(view, 'Add block').trigger('click')
    await flush()
    expect(squeeze(outline.text())).toContain('List: Backlog')
    expect(squeeze(view.text())).toContain('Items from')
    // The new list has no data until saved; the table keeps the stored view's.
    const unsaved = view.findAll('[data-block-unsaved]')
    expect(unsaved.map((n) => n.attributes('data-view-block'))).toEqual(['list'])

    await button(view, 'Save view').trigger('click')
    await flush()
    expect(puts).toHaveLength(1)
    expect(puts[0]?.slice(0, 2)).toEqual(['backlog', 0])
    const tree = puts[0]?.[2] as { root: { children: { id: string }[] } }
    expect(tree.root.children.map((b) => b.id)).toEqual(['table', 'list'])
    expect(squeeze(view.text())).toContain('Saved. The folder opens on this view (version 1).')
  })

  it('shows a 422’s errors on the field at their path', async () => {
    const { view } = await open(() =>
      Promise.reject(
        new ApiRequestError('invalid_view', 'The view is not valid', 422, {
          error: 'invalid_view',
          message: 'The view is not valid',
          errors: [
            { path: 'root.children.1.config.binding.folderId', message: 'Folder "x" is gone' },
            { path: 'root.children.1.id', message: 'Block ID "list" is already used' },
          ],
        }),
      ),
    )
    await addSelect(view).setValue('list')
    await button(view, 'Add block').trigger('click')
    await flush()
    await button(view, 'Save view').trigger('click')
    await flush()
    expect(squeeze(view.text())).toContain('The server found 2 problems, marked below.')
    expect(field(view, 'Items from')).toContain('Folder "x" is gone')
    // A problem no field shows is listed on the block.
    const blockErrors = view.get('[data-block-errors]')
    expect(squeeze(blockErrors.text())).toContain('Block ID "list" is already used (at id)')
    // The outline marks the block.
    const row = view.get('[data-outline-block="list"]')
    expect(squeeze(row.text())).toContain('2 problems')
  })

  it('keeps focus in the outline when a block is removed or moved to an end', async () => {
    const { view } = await open((_, __, tree) => Promise.resolve(stored(1, tree)))
    await addSelect(view).setValue('list')
    await button(view, 'Add block').trigger('click')
    await flush()
    const rowOf = (n: Element | null) =>
      n?.closest('[data-outline-block]')?.getAttribute('data-outline-block')
    const labelled = (label: string) => view.get(`button[aria-label="${label}"]`)

    // Moving the table down puts it last: Down is now disabled, so focus is on its Up.
    await labelled('Move Table: Backlog down').trigger('click')
    await flush()
    let focused = document.activeElement
    expect(rowOf(focused)).toBe('table')
    expect(focused?.getAttribute('aria-label')).toBe('Move Table: Backlog up')

    // Removing the first block: the one that took its place gets focus.
    await labelled('Remove List: Backlog').trigger('click')
    await flush()
    focused = document.activeElement
    expect(rowOf(focused)).toBe('table')
    expect(focused?.hasAttribute('data-outline-select')).toBe(true)
  })
})
