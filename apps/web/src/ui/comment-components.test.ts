import type { Comment, PrincipalRef } from '@16bit/core'
import { createSSRApp, h, type Component } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { describe, expect, it } from 'vitest'
import CommentComposer from './CommentComposer.vue'
import CommentItem from './CommentItem.vue'
import CommentList from './CommentList.vue'
import { principalLookup } from './comments.ts'
import MentionChip from './MentionChip.vue'
import ReactControl from './ReactControl.vue'
import ReactionPill from './ReactionPill.vue'
import RichTextView from './RichTextView.vue'

const render = (c: Component, props: Record<string, unknown> = {}) =>
  renderToString(createSSRApp({ render: () => h(c, props) }))

const principals: PrincipalRef[] = [
  { id: 'sara', name: 'Sara', kind: 'user' },
  { id: 'priya', name: 'Priya', kind: 'user' },
  { id: 'qa-agent', name: 'qa-agent', kind: 'agent' },
]
const principal = principalLookup(principals)
const now = new Date(2026, 10, 20, 16)

const comment = (over: Partial<Comment> = {}): Comment => ({
  id: 'c1',
  itemId: 'i1',
  hubId: 'h1',
  seq: 10,
  author: 'qa-agent',
  body: {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'Ping ' },
          { type: 'mention', attrs: { id: 'sara' } },
        ],
      },
    ],
  },
  markdown: 'Ping <@sara>',
  createdAt: new Date(2026, 10, 20, 9).toISOString(),
  reactions: [{ kind: 'agree', by: ['sara', 'priya'] }],
  ...over,
})

describe('ReactionPill', () => {
  it('is a toggle button named "Agree, 2 reactions"', async () => {
    const html = await render(ReactionPill, { kind: 'agree', count: 2, pressed: true })
    expect(html).toMatch(/^<button type="button"/)
    expect(html).toContain('aria-label="Agree, 2 reactions"')
    expect(html).toContain('aria-pressed="true"')
    expect(html).toContain('data-glyph="agree"')
  })

  it('is text, not a button, for a reader who may not react', async () => {
    const html = await render(ReactionPill, { kind: 'seen', count: 1, readonly: true })
    expect(html).not.toContain('<button')
    expect(html).not.toContain('aria-pressed')
    expect(html).toContain('<span class="sr-only">Seen, 1 reaction</span>')
  })
})

describe('ReactControl', () => {
  it('is a collapsed disclosure button', async () => {
    const html = await render(ReactControl, { kinds: ['agree', 'seen'] })
    expect(html).toMatch(/<button type="button" aria-expanded="false" aria-controls="[^"]+"/)
    expect(html).toMatch(/<\/svg> React <\/button>/)
    expect(html).not.toContain('React with')
  })

  it('renders nothing with nothing to offer', async () => {
    expect(await render(ReactControl, { kinds: [] })).toBe('<!---->')
  })
})

describe('MentionChip', () => {
  it('shows a person by name, with the link hairline but no link', async () => {
    const html = await render(MentionChip, { principal: principal('sara') })
    expect(html).toContain('Sara')
    expect(html).toContain('border-line2')
    expect(html).not.toContain('<a')
  })

  it('tags an agent', async () => {
    expect(await render(MentionChip, { principal: principal('qa-agent') })).toMatch(
      /qa-agent<span[^>]*> Agent<\/span>/,
    )
  })

  it('shows an unnamed principal by short ID, never a made-up name', async () => {
    const html = await render(MentionChip, { principal: principal('7f3c9a21e4b04d6c') })
    expect(html).toContain('7f3c9a21<span class="sr-only">, name not available</span>')
  })
})

describe('RichTextView with mentions', () => {
  it('shows mentions only in a comment body', async () => {
    const doc = comment().body
    expect(await render(RichTextView, { doc, mentions: true, principal })).toContain('data-mention')
    expect(await render(RichTextView, { doc })).not.toContain('data-mention')
  })
})

describe('CommentItem', () => {
  it('shows the author with the Agent tag, the date, the body and the pills', async () => {
    const html = await render(CommentItem, { comment: comment(), principal, me: 'sara', now })
    expect(html).toContain('<article')
    expect(html).toContain('aria-label="Comment by qa-agent"')
    expect(html).toMatch(/>qa-agent<\/span><span[^>]*>Agent<\/span>/)
    expect(html).toMatch(/<time datetime="[^"]+"[^>]*>Today<\/time>/)
    expect(html).toContain('data-mention')
    expect(html).toContain('Agree, 2 reactions')
    expect(html).not.toContain('edited')
  })

  it('says it was edited', async () => {
    const html = await render(CommentItem, {
      comment: comment({ editedAt: new Date(2026, 10, 20, 10).toISOString() }),
      principal,
      now,
    })
    expect(html).toContain('>edited<')
  })

  it('offers React and pressable pills to a reader who may react', async () => {
    const html = await render(CommentItem, {
      comment: comment(),
      principal,
      me: 'sara',
      canReact: true,
      now,
    })
    expect(html).toContain('aria-pressed="true"')
    expect(html).toMatch(/aria-expanded="false"/)
  })

  it('gives a viewer the counts as text and no React', async () => {
    const html = await render(CommentItem, { comment: comment(), principal, now })
    expect(html).not.toContain('<button')
    expect(html).toContain('Agree, 2 reactions')
  })

  it('keeps a deleted comment as a tombstone with no body and no reactions (D94)', async () => {
    const html = await render(CommentItem, {
      comment: comment({
        body: null,
        markdown: null,
        deletedAt: new Date(2026, 10, 20, 11).toISOString(),
        deletedBy: 'priya',
        reactions: [],
      }),
      principal,
      canReact: true,
      now,
    })
    expect(html).toContain('data-tombstone')
    expect(html).toContain('This comment was deleted by Priya.')
    expect(html).not.toContain('data-mention')
    expect(html).not.toContain('React')
  })

  it('shows an author the response does not name by short ID', async () => {
    const html = await render(CommentItem, {
      comment: comment({ author: '7f3c9a21e4b04d6c' }),
      principal,
      now,
    })
    expect(html).toContain('7f3c9a21<span class="sr-only">, name not available</span>')
    expect(html).not.toContain('>Agent<')
  })
})

describe('CommentList', () => {
  const composer = () => h('div', { 'data-test-composer': '' })

  it('lists comments under an h2 and the composer after them', async () => {
    const html = await renderToString(
      createSSRApp({
        render: () => h(CommentList, { comments: [comment()], principals, now }, { composer }),
      }),
    )
    expect(html).toMatch(/<h2 id="[^"]+" class="[^"]*">\s*Comments\s*<\/h2>/)
    expect(html).toContain('<ol')
    expect(html.indexOf('<article')).toBeLessThan(html.indexOf('data-test-composer'))
  })

  it('says "No comments yet" and keeps the composer when there are none', async () => {
    const html = await renderToString(
      createSSRApp({ render: () => h(CommentList, { comments: [], principals }, { composer }) }),
    )
    expect(html).toContain('No comments yet')
    expect(html).toContain('data-test-composer')
  })

  it.each([
    ['loading', 'Loading comments'],
    ['error', 'Comments could not load'],
    ['no-permission', 'You do not have access to these comments'],
    ['not-found', 'This item is not available'],
  ] as const)('shows %s in place of the list, without the composer', async (state, text) => {
    const html = await renderToString(
      createSSRApp({
        render: () => h(CommentList, { state, comments: [], principals }, { composer }),
      }),
    )
    expect(html).toContain(text)
    expect(html).not.toContain('data-test-composer')
    expect(html).not.toContain('role="alert"')
  })
})

describe('CommentComposer', () => {
  it('has the "Add a comment" editor, no toolbar and a Comment button', async () => {
    const html = await render(CommentComposer, { candidates: [] })
    expect(html).toContain('Add a comment')
    expect(html).not.toContain('role="toolbar"')
    expect(html).toMatch(/<button type="submit" disabled[^>]*><!--\[-->Comment<!--\]--><\/button>/)
  })

  it('lets a non-empty draft be posted', async () => {
    const html = await render(CommentComposer, { candidates: [], modelValue: comment().body })
    expect(html).toMatch(/<button type="submit" class="[^"]*"><!--\[-->Comment<!--\]--><\/button>/)
  })

  it('is busy and read-only while saving', async () => {
    const html = await render(CommentComposer, {
      candidates: [],
      modelValue: comment().body,
      state: 'saving',
    })
    expect(html).toContain('aria-busy="true"')
    expect(html).toMatch(/<button type="submit" disabled[^>]*><!--\[-->Posting<!--\]--><\/button>/)
  })

  it('shows why a post failed', async () => {
    const html = await render(CommentComposer, { candidates: [], error: 'Not posted.' })
    expect(html).toContain('role="alert"')
    expect(html).toContain('Not posted.')
  })

  it('gives a viewer the reason and no editor', async () => {
    const html = await render(CommentComposer, { candidates: [], state: 'no-permission' })
    expect(html).not.toContain('role="textbox"')
    expect(html).toContain('Commenters and up can comment.')
  })

  it('edits a comment in place: its own label, Save, and Cancel', async () => {
    const props = {
      candidates: [],
      modelValue: comment().body,
      label: 'Edit comment',
      submitText: 'Save',
      savingText: 'Saving',
      cancelable: true,
    }
    const html = await render(CommentComposer, props)
    expect(html).toContain('>Edit comment<')
    expect(html).toMatch(/<button type="button"[^>]*><!--\[-->Cancel<!--\]--><\/button>/)
    expect(html).toMatch(/<button type="submit" class="[^"]*"><!--\[-->Save<!--\]--><\/button>/)
    expect(await render(CommentComposer, { ...props, state: 'saving' })).toMatch(
      /<button type="button" disabled[^>]*><!--\[-->Cancel[\s\S]*><!--\[-->Saving<!--\]--><\/button>/,
    )
    expect(await render(CommentComposer, { candidates: [] })).not.toContain('Cancel')
  })
})

describe('the body slot, for editing in place', () => {
  const editor = ({ comment: c }: { comment: Comment }) =>
    c.id === 'c1' ? h('div', { 'data-test-editor': c.id }) : null

  it('replaces the body of a CommentItem', async () => {
    const html = await renderToString(
      createSSRApp({
        render: () => h(CommentItem, { comment: comment(), principal, now }, { body: editor }),
      }),
    )
    expect(html).toContain('data-test-editor="c1"')
    expect(html).not.toContain('data-mention')
    expect(html).toContain('Agree, 2 reactions')
  })

  it('passes through CommentList, and a comment it renders nothing for keeps its body', async () => {
    const html = await renderToString(
      createSSRApp({
        render: () =>
          h(
            CommentList,
            { comments: [comment(), comment({ id: 'c2', seq: 11 })], principals, now },
            { body: editor },
          ),
      }),
    )
    expect(html.match(/data-test-editor/g)).toHaveLength(1)
    expect(html.match(/data-mention/g)).toHaveLength(1)
  })
})
