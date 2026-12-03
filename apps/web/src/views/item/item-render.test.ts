import type {
  Backlink,
  Comment,
  HubDescription,
  Item,
  PrincipalRef,
  RevisionEntry,
  RevisionPatch,
} from '@16bit/core'
import { createSSRApp, defineComponent, h, type Component } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { renderToString } from 'vue/server-renderer'
import { describe, expect, it } from 'vitest'
import { ApiRequestError } from '../../api/client.ts'
import type { Load } from '../home/useDashboard.ts'
import { provideValueContext, type ValueContext } from '../hub/context.ts'
import { description, fakeApi, item, json } from '../hub/fixtures.test-utils.ts'
import { folderColumns } from '../hub/useHub.ts'
import BacklinksBlock from './BacklinksBlock.vue'
import HistoryBlock from './HistoryBlock.vue'
import ItemBody from './ItemBody.vue'
import ItemState from './ItemState.vue'
import { itemPageLink, type PageState } from './item-page.ts'
import type { BacklinkList } from './useBacklinks.ts'
import type { HistoryList } from './useHistory.ts'
import { createWorkspaceStore } from '../../sync/store.ts'
import ItemComments from './ItemComments.vue'
import { useComments, type CommentAccess, type CommentListState } from './useComments.ts'

// The item page (#119), rendered on the server.

const titled: HubDescription = {
  ...description,
  hub: { ...description.hub, titleAttributeId: 'title' },
}

function context(): ValueContext {
  return {
    workspaceId: 'w',
    fetchFn: fakeApi(() => json({ items: [], nextCursor: null })).fetchFn,
    actor: (id) =>
      id === 'lead'
        ? { id, name: 'Lea Lead', kind: 'person', known: true }
        : { id, name: id.slice(0, 8), kind: 'person', known: false },
    actorChoices: () => [],
    members: () => ({ state: 'ready' }),
    retryMembers: () => undefined,
    linkState: () => ({ access: 'unknown' }),
    resolveLinked: () => undefined,
    rememberLinked: () => undefined,
    hub: (): Load<HubDescription> => ({ state: 'ready', data: titled }),
    hubLookup: (id) => (id === 'bld' ? titled : 'error'),
    ensureHubs: () => undefined,
    retryHub: () => undefined,
    itemLink: (i: Item) => itemPageLink('w', i),
  }
}

function render(c: Component, props: Record<string, unknown>, slot?: () => unknown) {
  return renderWith(c, slot ? { default: slot } : undefined, props)
}

async function renderWith(
  c: Component,
  slots: Record<string, () => unknown> | undefined,
  props: Record<string, unknown>,
) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: { render: () => null } },
      {
        path: '/w/:workspaceId/hubs/:hubId/:folderId?',
        name: 'hub',
        component: { render: () => null },
      },
      { path: '/w/:workspaceId/items/:itemId', name: 'item', component: { render: () => null } },
    ],
  })
  const Host = defineComponent({
    setup() {
      provideValueContext(context())
      return () => h(c, props, slots)
    },
  })
  const app = createSSRApp(Host)
  app.use(router)
  await router.push('/')
  await router.isReady()
  return renderToString(app)
}

const text = (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ')

describe('ItemState', () => {
  const error = (status: number) => new ApiRequestError('x' as never, 'Server says no', status)
  const state = (page: PageState) => render(ItemState, { page }, () => 'BODY')

  it('shows loading, then the body once ready', async () => {
    expect(await state({ state: 'loading' })).toContain('Loading item')
    const ready = await state({ state: 'ready', item: item('i1', 1), hub: description })
    expect(ready).toContain('BODY')
  })

  it('says not available for a 404, without claiming the item does not exist', async () => {
    const html = await state({ state: 'not-found', error: error(404) })
    expect(html).toContain('data-state="not-found"')
    expect(text(html)).toContain('This item is not available')
    expect(text(html)).toContain('It may not exist, or it may not be shared with you.')
    expect(html).toContain('href="/"')
    expect(html).not.toContain('Try again')
  })

  it('shows no permission and error with a retry', async () => {
    expect(await state({ state: 'no-permission', error: error(403) })).toContain(
      'data-state="no-permission"',
    )
    const failed = await state({ state: 'error', error: error(500) })
    expect(failed).toContain('role="alert"')
    expect(failed).toContain('Server says no')
    expect(failed).toContain('Try again')
  })
})

const readyLinks = (entries: Backlink[] = [], hidden = 0, nextCursor: string | null = null) =>
  ({
    state: 'ready',
    data: { entries, hidden, nextCursor, more: false, moreError: null },
  }) as Load<BacklinkList>

function body(overrides: Record<string, unknown> = {}, comments?: () => unknown) {
  const shown = (overrides['item'] as Item | undefined) ?? item('i1', 12, { title: 'Ship it' })
  const hub = (overrides['hub'] as HubDescription | undefined) ?? titled
  return renderWith(ItemBody, comments ? { comments } : undefined, {
    workspaceId: 'w',
    item: shown,
    hub,
    columns: folderColumns(hub, shown.folderId),
    backlinks: readyLinks(),
    history: { state: 'loading' },
    readOnly: false,
    saving: false,
    ...overrides,
  })
}

describe('ItemBody', () => {
  it("titles the item from the hub's title attribute, with the trail and the mono ID", async () => {
    const html = await body()
    expect(html).toMatch(/<h1[^>]*>\s*Ship it\s*<\/h1>/)
    expect(html).toContain('aria-label="Breadcrumb"')
    expect(html).toContain('href="/w/w/hubs/bld"')
    expect(html).toMatch(/aria-current="page"[^>]*>BLD-12</)
  })

  it('links the folder in the trail when the item is in one', async () => {
    const html = await body({ item: { ...item('i1', 12, { title: 'Ship it' }), folderId: 'b' } })
    expect(html).toContain('href="/w/w/hubs/bld/b"')
    expect(text(html)).toContain('Bugs')
  })

  it('shows only the mono ID when the hub has no title attribute (D50)', async () => {
    const untitled = { ...description, hub: { ...description.hub, titleAttributeId: null } }
    const html = await body({ hub: untitled })
    expect(html).toMatch(/<h1 class="[^"]*font-mono[^"]*"[^>]*>\s*BLD-12\s*<\/h1>/)
    expect(html).not.toMatch(/<h1[^>]*>\s*Ship it/)
  })

  it('shows the external key in mono beside the ID only when the item has one (D64)', async () => {
    const plain = await body()
    expect(plain).not.toContain('data-external-key')
    expect(text(plain)).not.toContain('External key')
    const keyed = await body({
      item: { ...item('i1', 12, { title: 'Ship it' }), externalKey: 'src/app.ts' },
    })
    expect(keyed).toMatch(/<span class="[^"]*font-mono[^"]*" data-external-key>src\/app\.ts</)
    expect(keyed).toContain('aria-label="Copy external key"')
  })

  it('renders an editor for every attribute of the folder, and the details', async () => {
    const html = await body()
    expect(text(html)).toContain('Title (required)')
    expect(text(html)).toContain('Stage')
    expect(text(html)).toContain('Points')
    expect(html).toContain('value="Ship it"')
    expect(html).toMatch(/data-item-version[^>]*>1</)
    expect(text(html)).toContain('Lea Lead')
    expect(html).toContain('data-delete-item')
    expect(html).not.toContain('data-read-only')
  })

  it('is read-only without Delete for a reader who cannot change items', async () => {
    const html = await body({ readOnly: true })
    expect(html).toContain('data-read-only')
    // Focus moves to the note after a refused delete removes the button (#145).
    expect(html).toMatch(/<p[^>]*tabindex="-1"[^>]*data-read-only/)
    expect(html).not.toContain('data-delete-item')
    expect(html).toContain('You can view this but not change it.')
    expect(html).toMatch(/<input[^>]*disabled/)
  })

  it('shows a failed write as a notice, and that an edit is saving', async () => {
    const html = await body({
      saving: true,
      notice: 'BLD-12 was changed by someone else before your edit was saved.',
    })
    expect(html).toContain('data-notice')
    expect(html).toContain('role="alert"')
    expect(html).toContain('changed by someone else')
    expect(html).toContain('Saving…')
  })

  it('says so when the folder has no fields', async () => {
    const html = await body({ columns: [] })
    expect(html).toContain('This folder has no fields yet.')
  })

  it('puts the fields in Details, beside the comments (Q9)', async () => {
    const html = await body({}, () => h('div', { 'data-test-comments': '' }))
    expect(html).toMatch(/<aside aria-label="Details"[\s\S]*data-details[\s\S]*Title \(required\)/)
    expect(html.indexOf('data-test-comments')).toBeLessThan(html.indexOf('aria-label="Details"'))
    expect(html).not.toContain('data-description')
  })

  const notes = {
    ...description.attributes[0],
    id: 'notes',
    name: 'Notes',
    type: 'rich_text',
    config: {},
  } as HubDescription['attributes'][number]
  const withNotes = (descriptionAttributeId?: string): HubDescription => ({
    ...titled,
    hub: { ...titled.hub, ...(descriptionAttributeId ? { descriptionAttributeId } : {}) },
    attributes: [...titled.attributes, notes],
    folderAttributes: [
      ...titled.folderAttributes,
      {
        workspaceId: 'w',
        hubId: 'bld',
        folderId: 'bld',
        attributeId: 'notes',
        position: 3,
        required: false,
      },
    ],
  })

  it('shows the hub’s description attribute as the Description, not among the fields (D101)', async () => {
    const html = await body({ hub: withNotes('notes') }, () =>
      h('div', { 'data-test-comments': '' }),
    )
    expect(html).toMatch(/<section[^>]*data-description[\s\S]*<h2[^>]*>Description<\/h2>/)
    const details = html.slice(html.indexOf('aria-label="Details"'))
    expect(text(details)).not.toContain('Notes')
    // The description comes before the comments, both outside Details.
    expect(html.indexOf('data-description')).toBeLessThan(html.indexOf('data-test-comments'))
  })

  it('names a description attribute called otherwise for screen readers only: the heading shows Description', async () => {
    for (const name of ['Notes', 'Acceptance criteria']) {
      const hub = withNotes('notes')
      const renamed = {
        ...hub,
        attributes: hub.attributes.map((a) => (a.id === 'notes' ? { ...a, name } : a)),
      }
      const html = await body({ hub: renamed })
      const section = html.slice(
        html.indexOf('data-description'),
        html.indexOf('aria-label="Details"'),
      )
      expect(section, name).toMatch(new RegExp(`<span id="[^"]*-label" class="sr-only">${name}<`))
      expect(section.match(/>Description</g), name).toHaveLength(1)
    }
  })

  it('names a description attribute called Description once, by the heading, editable and read-only (BLD-57)', async () => {
    for (const readOnly of [false, true]) {
      const hub = withNotes('notes')
      const named = {
        ...hub,
        attributes: hub.attributes.map((a) =>
          a.id === 'notes' ? { ...a, name: 'Description' } : a,
        ),
      }
      const html = await body({ hub: named, readOnly })
      const start = html.lastIndexOf('<section', html.indexOf('data-description'))
      const section = html.slice(start, html.indexOf('aria-label="Details"'))
      // One region, named by its heading; the editor draws and hides no name of its own.
      const headingId = /<h2 id="([^"]+)"[^>]*>Description<\/h2>/.exec(section)?.[1]
      expect(headingId, String(readOnly)).toBeTruthy()
      expect(/aria-labelledby="([^"]+)"/.exec(section)?.[1], String(readOnly)).toBe(headingId)
      expect(section.match(/>Description</g), String(readOnly)).toHaveLength(1)
      expect(section, String(readOnly)).not.toContain('role="region"')
      expect(section, String(readOnly)).not.toContain('aria-label="Description"')
    }
  })

  it('says Details has no other fields when the description is the folder’s only one', async () => {
    const hub = withNotes('notes')
    const only = {
      ...hub,
      folderAttributes: hub.folderAttributes.filter((f) => f.attributeId === 'notes'),
    }
    const html = await body({ hub: only, columns: folderColumns(only, 'bld') })
    expect(text(html)).toContain('This folder has no fields besides the description.')
  })

  it('keeps rich text as a field when the hub has no description attribute', async () => {
    const html = await body({ hub: withNotes() })
    expect(html).not.toContain('data-description')
    expect(text(html.slice(html.indexOf('aria-label="Details"')))).toContain('Notes')
  })
})

describe('ItemComments', () => {
  const comment = (id: string, author: string, over: Partial<Comment> = {}): Comment => ({
    id,
    itemId: 'i1',
    hubId: 'bld',
    seq: 4,
    author,
    body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: id }] }] },
    markdown: id,
    createdAt: '2026-12-01T10:00:00.000Z',
    reactions: [{ kind: 'agree', by: ['p2'] }],
    ...over,
  })
  const principals: PrincipalRef[] = [
    { id: 'p1', name: 'Sara', kind: 'user' },
    { id: 'agent-qa', name: 'qa', kind: 'agent' },
  ]
  const access = (over: Partial<CommentAccess> = {}): CommentAccess => ({
    me: 'p1',
    comment: true,
    react: true,
    edit: (c) => c.author === 'p1',
    remove: (c) => c.author === 'p1',
    ...over,
  })
  function comments(list: Comment[], state: CommentListState = 'ready') {
    const store = createWorkspaceStore('w')
    for (const c of list) store.applyComment(c, 9)
    const c = useComments('w', 'i1', { store, fetchFn: fakeApi(() => json({})).fetchFn })
    c.state.value = state
    return c
  }
  const show = (list: Comment[], a: CommentAccess | null, state: CommentListState = 'ready') =>
    render(ItemComments, {
      comments: comments(list, state),
      access: a,
      principals,
      candidates: [],
    })

  it('names an agent author with the Agent tag from principals (Q14)', async () => {
    const html = await show([comment('c1', 'agent-qa')], access())
    expect(html).toContain('aria-label="Comment by qa"')
    expect(text(html)).toContain('qa Agent')
  })

  it('gives a commenter reaction buttons and a menu on their own comments only', async () => {
    const html = await show([comment('c1', 'p1'), comment('c2', 'agent-qa')], access())
    expect(html).toMatch(/<button[^>]*aria-pressed="false"[^>]*data-reaction-pill/)
    expect(html).toContain('aria-label="Actions for the comment by Sara"')
    expect(html).not.toContain('aria-label="Actions for the comment by qa"')
  })

  it('gives a viewer no composer and no reaction buttons, with a note saying why', async () => {
    const html = await show(
      [comment('c1', 'p1')],
      access({ comment: false, react: false, edit: () => false, remove: () => false }),
    )
    expect(html).not.toMatch(/<button[^>]*data-reaction-pill/)
    expect(html).toContain('data-reaction-pill')
    expect(text(html)).toContain('You can read comments here but not add them.')
    expect(html).not.toContain('<form')
    expect(html).not.toContain('aria-haspopup="menu"')
  })

  it('shows nothing to write with while the reader’s role is not known', async () => {
    const html = await show([], null)
    expect(text(html)).toContain('No comments yet')
    expect(html).not.toContain('data-comment-composer')
  })

  it('shows the list’s states', async () => {
    expect(text(await show([], access(), 'loading'))).toContain('Loading comments')
    expect(text(await show([], access(), 'error'))).toContain('Comments could not load')
    expect(text(await show([], access(), 'no-permission'))).toContain(
      'You do not have access to these comments',
    )
  })
})

describe('BacklinksBlock', () => {
  const links = (list: Load<BacklinkList>) => render(BacklinksBlock, { list })

  it('lists linking items as chips to their page, with the attribute they link through', async () => {
    const html = await links(
      readyLinks([{ attributeId: 'title', item: item('a', 3, { title: 'Parent' }) }]),
    )
    expect(html).toContain('data-backlink="a"')
    expect(html).toContain('BLD-3')
    expect(html).toContain('href="/w/w/items/a"')
    expect(text(html)).toContain('Parent')
    expect(text(html)).toContain('in Title')
    expect(html).not.toContain('data-backlinks-empty')
  })

  it('counts hidden links without naming them', async () => {
    const html = await links(readyLinks([], 3))
    expect(text(html)).toContain('3 links from items you cannot see.')
    expect(html).not.toContain('data-backlinks-empty')
  })

  it('says when nothing links here', async () => {
    expect(await links(readyLinks())).toContain('No items link here.')
  })

  it('offers more when there is another page', async () => {
    expect(await links(readyLinks([], 0, 'c1'))).toContain('Show more')
  })

  it('announces when more links could not be loaded, keeping the ones it has (#145)', async () => {
    const list = readyLinks([{ attributeId: 'title', item: item('a', 3) }], 0, 'c1')
    if (list.state === 'ready') {
      list.data.moreError = new ApiRequestError('internal', 'Down', 500)
    }
    const html = await links(list)
    expect(html).toMatch(/role="alert"[^>]*>[\s\S]*More links could not be loaded\.[\s\S]*Down/)
    expect(html).toContain('data-backlink="a"')
    expect(html).toContain('Show more')
  })

  it('shows loading and error states', async () => {
    expect(await links({ state: 'loading' })).toContain('Loading links')
    const failed = await links({
      state: 'error',
      error: new ApiRequestError('internal', 'Down', 500),
    })
    expect(failed).toContain('Links to this item could not be loaded')
    expect(failed).toContain('Try again')
  })
})

const rev = (
  seq: number,
  version: number,
  patch: RevisionPatch,
  cause: RevisionEntry['cause'] = null,
): RevisionEntry => ({
  seq,
  version,
  op: patch.op,
  patch,
  actor: 'lead',
  at: '2026-11-20T10:00:00.000Z',
  cause,
})

const readyHistory = (entries: RevisionEntry[], nextCursor: string | null = null) =>
  ({
    state: 'ready',
    data: { entries, nextCursor, more: false, moreError: null, refreshError: null },
  }) as Load<HistoryList>

describe('HistoryBlock', () => {
  const history = (list: Load<HistoryList>) => render(HistoryBlock, { list, hub: titled })
  const failed = (status: number) =>
    history({ state: 'error', error: new ApiRequestError('x' as never, 'Down', status) })

  it('lists who changed what, newest first, with old and new values', async () => {
    const html = await history(
      readyHistory([
        rev(9, 2, { op: 'update', values: { title: 'Ship it now', stage: 'done' } }),
        rev(4, 1, { op: 'create', folderId: 'bld', values: { title: 'Ship it' } }),
      ]),
    )
    const t = text(html)
    expect(html.indexOf('data-history-entry="9"')).toBeLessThan(
      html.indexOf('data-history-entry="4"'),
    )
    expect(t).toContain('Lea Lead changed')
    expect(t).toContain('Lea Lead created the item')
    expect(t).toContain('change 9')
    expect(html).toContain('datetime="2026-11-20T10:00:00.000Z"')
    expect(t).toMatch(/Title from Ship it → to Ship it now/)
    // Stage was not set at create, which is loaded, so it was empty.
    expect(t).toMatch(/Stage from empty → to Done/)
  })

  it('shows only the new value when the older one is not loaded', async () => {
    const t = text(
      await history(readyHistory([rev(9, 5, { op: 'update', values: { title: 'New' } })], 'c1')),
    )
    expect(t).toContain('Title New')
    expect(t).not.toContain('from')
    expect(t).toContain('Show older')
  })

  it('says cleared for a removed value and names removed fields without their values', async () => {
    const t = text(
      await history(
        readyHistory([rev(9, 5, { op: 'update', values: { points: null, gone: 'x' } })]),
      ),
    )
    expect(t).toContain('Points cleared')
    expect(t).toContain('A removed field')
    expect(t).not.toContain(' x ')
  })

  it('shows the cause: note, evidence links with their host, and the change it follows', async () => {
    const html = await history(
      readyHistory([
        rev(
          9,
          2,
          { op: 'update', values: { title: 'B' } },
          {
            note: 'Customer asked for it',
            evidence: ['https://github.com/m3di/16bit/pull/220', 'http://example.com/'],
            causedBy: 4,
          },
        ),
        rev(4, 1, { op: 'create', folderId: 'bld', values: { title: 'A' } }, { causedBy: 2 }),
      ]),
    )
    expect(text(html)).toContain('Customer asked for it')
    expect(html).toMatch(
      /<a href="https:\/\/github.com\/m3di\/16bit\/pull\/220" target="_blank" rel="noopener noreferrer"[^>]*><span>github.com<\/span><span class="text-ink3">\/m3di\/16bit\/pull\/220<\/span>/,
    )
    expect(html).toMatch(/<span>example.com<\/span><span class="text-ink3"><\/span>/)
    expect(text(html)).toContain('(opens in a new tab)')
    // On this item and loaded: a link to its entry. Elsewhere: the number only.
    expect(html).toMatch(/<a href="#change-4"[^>]*>change 4<\/a>/)
    expect(html).toContain('id="change-4"')
    expect(text(html)).toContain('Follows change 2')
    expect(html).not.toContain('href="#change-2"')
  })

  it('never links evidence that is not http or https', async () => {
    const html = await history(
      readyHistory([
        rev(
          9,
          2,
          { op: 'update', values: {} },
          { evidence: ['javascript:alert(1)', 'mailto:a@b.c'] },
        ),
      ]),
    )
    expect(html).not.toContain('href="javascript')
    expect(html).not.toContain('href="mailto')
    expect(text(html)).toContain('javascript:alert(1)')
  })

  it('names list values after their change, apart from the field on the page', async () => {
    const owner = {
      ...titled.attributes[0],
      id: 'owner',
      name: 'Owner',
      type: 'actor',
      config: { multiple: true },
    } as HubDescription['attributes'][number]
    const html = await render(HistoryBlock, {
      list: readyHistory([rev(9, 2, { op: 'update', values: { owner: ['lead'] } })]),
      hub: { ...titled, attributes: [...titled.attributes, owner] },
    })
    expect(html).toContain('aria-label="Owner in change 9"')
    expect(html).toContain('aria-label="Fields changed in change 9"')
    expect(text(html)).toContain('Lea Lead')
  })

  it('has loading, empty, error, no-permission and not-found states', async () => {
    expect(await history({ state: 'loading' })).toContain('Loading history')
    expect(text(await history(readyHistory([])))).toContain('No changes recorded yet.')
    const error = await failed(500)
    expect(error).toContain('role="alert"')
    expect(text(error)).toContain('The history could not be loaded')
    expect(error).toContain('Try again')
    expect(await failed(403)).toContain('data-state="no-permission"')
    const missing = await failed(404)
    expect(missing).toContain('data-state="not-found"')
    expect(text(missing)).toContain('This history is not available')
    expect(text(missing)).toContain('It may not exist, or it may not be shared with you.')
    expect(missing).not.toContain('Try again')
  })

  it('keeps what it has when older or newer changes fail to load', async () => {
    const list = readyHistory([rev(9, 2, { op: 'update', values: { title: 'B' } })], 'c1')
    if (list.state === 'ready') {
      list.data.moreError = new ApiRequestError('internal', 'Down', 500)
      list.data.refreshError = new ApiRequestError('internal', 'Down', 500)
    }
    const t = text(await history(list))
    expect(t).toContain('Older changes could not be loaded.')
    expect(t).toContain('Newer changes could not be loaded.')
    expect(t).toContain('change 9')
  })

  it("says an unreadable change can't be shown, keeping who and when, and no old value behind it", async () => {
    const unreadable: RevisionEntry = {
      ...rev(7, 2, { op: 'update', values: {} }, { note: 'Imported from the old tracker' }),
      at: '2026-11-21T08:30:00.000Z',
      patch: null,
      unreadable: true,
    }
    const html = await history(
      readyHistory([
        rev(9, 3, { op: 'update', values: { title: 'C' } }),
        unreadable,
        rev(4, 1, { op: 'create', folderId: 'bld', values: { title: 'A' } }),
      ]),
    )
    const raw = (seq: number) =>
      html.slice(html.indexOf(`data-history-entry="${String(seq)}"`)).split('</li>')[0] ?? ''
    const entry = (seq: number) => text(raw(seq)).replace(/&#39;/g, "'")
    expect(entry(7)).toContain('Lea Lead changed')
    expect(entry(7)).toContain('change 7')
    expect(entry(7)).toContain("This change can't be shown")
    // Its own time, not one the other entries share.
    expect(raw(7)).toContain('datetime="2026-11-21T08:30:00.000Z"')
    // Its cause still shows.
    expect(raw(7)).toContain('data-history-cause')
    expect(entry(7)).toContain('Imported from the old tracker')
    expect(html.match(/data-history-unreadable/g)).toHaveLength(1)
    // The title before change 9 is unknown: the unreadable change may have set it.
    expect(entry(9)).toContain('Title C')
    expect(entry(9)).not.toContain('from')
    expect(entry(4)).toContain('Lea Lead created the item')
  })
})

describe('ItemBody history', () => {
  it('shows the History section beside the details', async () => {
    const html = await body({
      history: readyHistory([
        rev(4, 1, { op: 'create', folderId: 'bld', values: { title: 'Ship it' } }),
      ]),
    })
    expect(html).toContain('data-history')
    expect(text(html)).toContain('created the item')
  })
})
