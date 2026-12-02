// @vitest-environment client-node
import type { Comment, ReactionKind } from '@16bit/core'
import { describe, expect, it, vi } from 'vitest'
import { nextTick, reactive } from 'vue'
import { activeElement, findAll, fire, mount, type FakeNode } from '../test/fake-dom.ts'
import CommentItem from './CommentItem.vue'
import { principalLookup } from './comments.ts'
import ReactControl from './ReactControl.vue'

// The reaction controls' behaviour (D98, Q6): pills toggle the reader's reaction, and React
// adds a kind no pill shows yet, then gets out of the way.

const buttons = (root: FakeNode) => findAll(root, (n) => n.tag === 'button')
const named = (root: FakeNode, name: string) => {
  const found = buttons(root).find(
    (b) => b.props['aria-label'] === name || b.children.some((c) => c.text.trim() === name),
  )
  if (!found) throw new Error(`no button ${name}`)
  return found
}
const esc = { key: 'Escape', stopPropagation: () => undefined, preventDefault: () => undefined }

describe('ReactControl', () => {
  it('opens on the first kind, and a choice adds it and folds back onto React', async () => {
    const onAdd = vi.fn()
    const view = mount(ReactControl, { kinds: ['agree', 'seen'], onAdd })
    const toggle = named(view.root, 'React')
    expect(findAll(view.root, (n) => n.props['role'] === 'group')).toEqual([])

    fire(toggle, 'click')
    await nextTick()
    await nextTick()
    const group = findAll(view.root, (n) => n.props['role'] === 'group')[0]
    expect(toggle.props['aria-expanded']).toBe('true')
    expect(group?.props['id']).toBe(toggle.props['aria-controls'])
    expect(group?.props['aria-label']).toBe('Add a reaction')
    expect(activeElement(view.root)).toBe(named(view.root, 'React with Agree'))

    fire(named(view.root, 'React with Seen'), 'click')
    await nextTick()
    await nextTick()
    expect(onAdd).toHaveBeenCalledWith('seen')
    expect(toggle.props['aria-expanded']).toBe('false')
    expect(activeElement(view.root)).toBe(toggle)
  })

  it('folds away on Escape, back onto React, adding nothing', async () => {
    const onAdd = vi.fn()
    const view = mount(ReactControl, { kinds: ['agree'], onAdd })
    const toggle = named(view.root, 'React')
    fire(toggle, 'click')
    await nextTick()

    const root = findAll(view.root, (n) => n.props['data-react-control'] !== undefined)[0]
    if (!root) throw new Error('no control')
    fire(root, 'keydown', esc)
    await nextTick()
    await nextTick()
    expect(toggle.props['aria-expanded']).toBe('false')
    expect(activeElement(view.root)).toBe(toggle)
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

  it('a pressed pill takes the reaction back, an unpressed one adds it', () => {
    const onReact = vi.fn()
    const mine = mount(CommentItem, { comment, principal, me: 'sara', canReact: true, onReact })
    fire(named(mine.root, 'Agree, 1 reaction'), 'click')
    expect(onReact).toHaveBeenLastCalledWith('agree', false)

    const theirs = mount(CommentItem, { comment, principal, me: 'kofi', canReact: true, onReact })
    fire(named(theirs.root, 'Agree, 1 reaction'), 'click')
    expect(onReact).toHaveBeenLastCalledWith('agree', true)
  })

  it('React adds a new kind', async () => {
    const onReact = vi.fn()
    const view = mount(CommentItem, { comment, principal, me: 'kofi', canReact: true, onReact })
    fire(named(view.root, 'React'), 'click')
    await nextTick()
    fire(named(view.root, 'React with Seen'), 'click')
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
    const view = mount(CommentItem, props)
    fire(named(view.root, 'React'), 'click')
    await nextTick()
    fire(named(view.root, 'React with Seen'), 'click')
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
    expect(activeElement(view.root)).toBe(named(view.root, 'Seen, 1 reaction'))
  })

  it('forgets the focus target when the write fails, so a later pill does not take focus', async () => {
    const { props, view } = await addSeenThroughReact()
    props.pending = []
    await settle()
    const before = activeElement(view.root)

    props.comment = withSeen(['priya'])
    await settle()
    expect(activeElement(view.root)).toBe(before)
    expect(activeElement(view.root)).not.toBe(named(view.root, 'Seen, 1 reaction'))
  })
})

describe('ReactControl and Escape', () => {
  it('leaves Escape alone while closed, so a dialog around it still gets it', () => {
    const view = mount(ReactControl, { kinds: ['agree'] })
    const root = findAll(view.root, (n) => n.props['data-react-control'] !== undefined)[0]
    if (!root) throw new Error('no control')
    const stopPropagation = vi.fn()
    fire(root, 'keydown', { key: 'Escape', stopPropagation, preventDefault: () => undefined })
    expect(stopPropagation).not.toHaveBeenCalled()
  })

  it('stops Escape while open', async () => {
    const view = mount(ReactControl, { kinds: ['agree'] })
    fire(named(view.root, 'React'), 'click')
    await nextTick()
    const root = findAll(view.root, (n) => n.props['data-react-control'] !== undefined)[0]
    if (!root) throw new Error('no control')
    const stopPropagation = vi.fn()
    fire(root, 'keydown', { key: 'Escape', stopPropagation, preventDefault: () => undefined })
    expect(stopPropagation).toHaveBeenCalled()
  })
})
