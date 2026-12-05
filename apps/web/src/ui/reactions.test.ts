// @vitest-environment happy-dom
import type { Comment, ReactionKind } from '@16bit/core'
import type { VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { nextTick, reactive } from 'vue'
import { mountIn, squeeze } from '../test/mount.ts'
import CommentItem from './CommentItem.vue'
import { principalLookup } from './comments.ts'
import ReactControl from './ReactControl.vue'

// The reaction controls' behaviour (D98, Q6): pills toggle the reader's reaction, and React
// adds a kind no pill shows yet, then gets out of the way.

const named = (view: VueWrapper, name: string) => {
  const found = view
    .findAll('button')
    .find((b) => b.attributes('aria-label') === name || squeeze(b.text()) === name)
  if (!found) throw new Error(`no button ${name}`)
  return found
}
const focused = () => document.activeElement

/** Presses Escape in the control; true when the press got past it, up to the document. */
async function escapeReachesPage(view: VueWrapper) {
  let reached = false
  const listen = () => {
    reached = true
  }
  document.addEventListener('keydown', listen)
  await view.get('[data-react-control]').trigger('keydown', { key: 'Escape' })
  document.removeEventListener('keydown', listen)
  return reached
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('ReactControl', () => {
  it('opens on the first kind, and a choice adds it and folds back onto React', async () => {
    const onAdd = vi.fn()
    const view = mountIn(ReactControl, { kinds: ['agree', 'seen'], onAdd })
    const toggle = named(view, 'React')
    expect(view.findAll('[role="group"]')).toEqual([])

    await toggle.trigger('click')
    await nextTick()
    const group = view.get('[role="group"]')
    expect(toggle.attributes('aria-expanded')).toBe('true')
    expect(group.attributes('id')).toBe(toggle.attributes('aria-controls'))
    expect(group.attributes('aria-label')).toBe('Add a reaction')
    expect(focused()).toBe(named(view, 'React with Agree').element)

    await named(view, 'React with Seen').trigger('click')
    await nextTick()
    expect(onAdd).toHaveBeenCalledWith('seen')
    expect(toggle.attributes('aria-expanded')).toBe('false')
    expect(focused()).toBe(toggle.element)
  })

  it('folds away on Escape, back onto React, adding nothing', async () => {
    const onAdd = vi.fn()
    const view = mountIn(ReactControl, { kinds: ['agree'], onAdd })
    const toggle = named(view, 'React')
    await toggle.trigger('click')

    await view.get('[data-react-control]').trigger('keydown', { key: 'Escape' })
    await nextTick()
    expect(toggle.attributes('aria-expanded')).toBe('false')
    expect(focused()).toBe(toggle.element)
    expect(onAdd).not.toHaveBeenCalled()
  })
})

describe('CommentItem reactions', () => {
  const comment: Comment = {
    id: 'c1',
    itemId: 'i1',
    hubId: 'h1',
    seq: 1,
    author: 'kofi',
    body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x' }] }] },
    markdown: 'x',
    createdAt: '2026-11-13T10:00:00Z',
    reactions: [{ kind: 'agree', by: ['sara'] }],
  }
  const principal = principalLookup([])

  it('a pressed pill takes the reaction back, an unpressed one adds it', async () => {
    const onReact = vi.fn()
    const mine = mountIn(CommentItem, { comment, principal, me: 'sara', canReact: true, onReact })
    await named(mine, 'Agree, 1 reaction').trigger('click')
    expect(onReact).toHaveBeenLastCalledWith('agree', false)

    const theirs = mountIn(CommentItem, { comment, principal, me: 'kofi', canReact: true, onReact })
    await named(theirs, 'Agree, 1 reaction').trigger('click')
    expect(onReact).toHaveBeenLastCalledWith('agree', true)
  })

  it('React adds a new kind', async () => {
    const onReact = vi.fn()
    const view = mountIn(CommentItem, { comment, principal, me: 'kofi', canReact: true, onReact })
    await named(view, 'React').trigger('click')
    await named(view, 'React with Seen').trigger('click')
    expect(onReact).toHaveBeenCalledWith('seen', true)
  })

  const withSeen = (by: string[]): Comment => ({
    ...comment,
    reactions: [...comment.reactions, { kind: 'seen', by }],
  })

  async function addSeenThroughReact() {
    const props = reactive({
      comment,
      principal,
      me: 'kofi',
      canReact: true,
      pending: [] as ReactionKind[],
      onReact: vi.fn(),
    })
    const view = mountIn(CommentItem, props)
    await named(view, 'React').trigger('click')
    await named(view, 'React with Seen').trigger('click')
    props.pending = ['seen']
    await nextTick()
    return { props, view }
  }
  const settle = async () => {
    for (let i = 0; i < 3; i++) await nextTick()
  }

  it('moves focus to the new pill once the reaction is stored', async () => {
    const { props, view } = await addSeenThroughReact()
    props.comment = withSeen(['kofi'])
    props.pending = []
    await settle()
    expect(focused()).toBe(named(view, 'Seen, 1 reaction').element)
  })

  it('forgets the focus target when the write fails, so a later pill does not take focus', async () => {
    const { props, view } = await addSeenThroughReact()
    props.pending = []
    await settle()

    // Someone else's Seen arrives later: its pill appears, and React, with no kind left to add,
    // goes. Focus is not moved to the pill.
    props.comment = withSeen(['priya'])
    await settle()
    expect(focused()).not.toBe(named(view, 'Seen, 1 reaction').element)
    expect(focused()?.hasAttribute('data-reaction-pill')).toBe(false)
  })
})

describe('ReactControl and Escape', () => {
  it('leaves Escape alone while closed, so a dialog around it still gets it', async () => {
    const view = mountIn(ReactControl, { kinds: ['agree'] })
    expect(await escapeReachesPage(view)).toBe(true)
  })

  it('stops Escape while open', async () => {
    const view = mountIn(ReactControl, { kinds: ['agree'] })
    await named(view, 'React').trigger('click')
    expect(await escapeReachesPage(view)).toBe(false)
  })
})
