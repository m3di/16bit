import { describe, expect, it } from 'vitest'
import {
  activityBlockConfigSchema,
  activityEntrySchema,
  activityQuerySchema,
  API_ERROR_CODES,
  changesMessageSchema,
  changesPageSchema,
  checkEntryBlock,
  checkHubTemplate,
  COMMENT_MAX_BYTES,
  commentPageSchema,
  commentsBlockDataSchema,
  MAX_ENTRY_BLOCK_LIMIT,
  MAX_PRINCIPAL_REFS,
  commentBodyDocSchema,
  commentBodyFromText,
  commentBodyInputSchema,
  commentChangeSchema,
  commentMentions,
  commentPageQuerySchema,
  commentSchema,
  commentsBlockConfigSchema,
  createCommentSchema,
  deleteCommentBodySchema,
  documentBlockConfigSchema,
  editCommentSchema,
  HUB_TEMPLATE_FORMAT,
  hubSchema,
  itemReadSchema,
  M6_BLOCK_TYPES,
  MAX_COMMENT_MENTIONS,
  MCP_M6_TOOLS,
  MCP_TOOLS,
  mentionsPageSchema,
  mentionsQuerySchema,
  REACTION_KINDS,
  reactionKindSchema,
  richTextDocSchema,
  richTextPlainText,
  richTextToMarkdown,
  updateHubSchema,
  type Attribute,
  type Comment,
  type CommentBody,
  type HubTemplateInput,
  type M6Block,
} from './index.ts'

// M6 contracts (M6-01, D93 to D106): comments, mentions, reactions, activity, names, the
// description attribute, the M6 blocks and the comment MCP tools.

const text = (t: string) => ({ type: 'text' as const, text: t })
const mention = (id: string) => ({ type: 'mention' as const, attrs: { id } })
const doc = (...content: unknown[]) => ({ type: 'doc', content: [{ type: 'paragraph', content }] })

const comment: Comment = {
  id: 'c1',
  itemId: 'i1',
  hubId: 'h1',
  seq: 7,
  author: 'agent-backend',
  body: doc(text('Done, '), mention('agent-qa')) as CommentBody,
  markdown: 'Done, <@agent-qa>',
  createdAt: '2026-12-02T10:00:00.000Z',
  reactions: [{ kind: 'agree', by: ['u1'] }],
}

describe('comment bodies (D93, D97)', () => {
  const ok = (v: unknown) => commentBodyDocSchema.safeParse(v).success

  it('take the rich text node set plus inline mentions', () => {
    expect(ok(doc(text('Hi '), mention('agent-qa'), { type: 'hardBreak' }))).toBe(true)
    expect(
      ok({
        type: 'doc',
        content: [
          { type: 'heading', attrs: { level: 3 }, content: [text('Plan')] },
          {
            type: 'bulletList',
            content: [
              { type: 'listItem', content: [{ type: 'paragraph', content: [mention('u1')] }] },
            ],
          },
        ],
      }),
    ).toBe(true)
  })

  it('a rich text attribute value still refuses a mention', () => {
    const value = doc(text('Hi '), mention('agent-qa'))
    expect(richTextDocSchema.safeParse(value).success).toBe(false)
    expect(richTextDocSchema.safeParse(doc(text('Hi'))).success).toBe(true)
  })

  it('store only the mentioned ID, never a label or anything else', () => {
    expect(ok(doc({ type: 'mention', attrs: { id: 'u1', label: 'Sara' } }))).toBe(false)
    expect(ok(doc({ type: 'mention', attrs: { id: 'has space' } }))).toBe(false)
    expect(ok(doc({ type: 'mention', attrs: { id: '__proto__' } }))).toBe(false)
    expect(ok(doc({ type: 'mention' }))).toBe(false)
    expect(ok(doc({ type: 'mention', attrs: { id: 'u1' }, marks: [] }))).toBe(false)
  })

  it('are not empty', () => {
    expect(ok({ type: 'doc', content: [] })).toBe(false)
    expect(ok({ type: 'doc', content: [{ type: 'paragraph' }] })).toBe(false)
    expect(ok(doc(text('  ')))).toBe(false)
    // A mention alone says something.
    expect(ok(doc(mention('u1')))).toBe(true)
  })

  it(`mention at most ${String(MAX_COMMENT_MENTIONS)} principals, a repeat counted once`, () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => mention(`p${String(i)}`))
    expect(ok(doc(...many(MAX_COMMENT_MENTIONS)))).toBe(true)
    expect(ok(doc(...many(MAX_COMMENT_MENTIONS), mention('p0')))).toBe(true)
    expect(ok(doc(...many(MAX_COMMENT_MENTIONS + 1)))).toBe(false)
    expect(
      commentMentions(doc(mention('b'), text('x'), mention('a'), mention('b')) as CommentBody),
    ).toEqual(['b', 'a'])
  })

  it(`are at most ${String(COMMENT_MAX_BYTES)} bytes of JSON and 10 levels deep`, () => {
    const fits = doc(text('x'.repeat(COMMENT_MAX_BYTES - 200)))
    expect(ok(fits)).toBe(true)
    expect(ok(doc(text('x'.repeat(COMMENT_MAX_BYTES))))).toBe(false)
    // Lists take two levels each, from the doc's 2: four lists reach 10, five go past.
    const nest = (levels: number): unknown =>
      levels === 0
        ? { type: 'paragraph', content: [text('deep')] }
        : {
            type: 'bulletList',
            content: [
              {
                type: 'listItem',
                content: [{ type: 'paragraph', content: [text('x')] }, nest(levels - 1)],
              },
            ],
          }
    const deep = (n: number) => ({
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [{ type: 'listItem', content: [{ type: 'paragraph' }, nest(n - 1)] }],
        },
      ],
    })
    expect(ok(deep(4))).toBe(true)
    expect(ok(deep(5))).toBe(false)
    // The same document is fine as an attribute value (14 levels).
    expect(richTextDocSchema.safeParse(deep(5)).success).toBe(true)
  })

  it('render mentions as <@id> in plain text and Markdown', () => {
    const body = doc(text('Ask *'), mention('agent-qa'), text(' first')) as CommentBody
    expect(richTextPlainText(body)).toBe('Ask *<@agent-qa> first')
    expect(richTextToMarkdown(body)).toBe('Ask \\*<@agent-qa> first')
  })
})

describe('commentBodyFromText (D103)', () => {
  it('splits paragraphs on blank lines and keeps other line breaks', () => {
    expect(commentBodyFromText('One\ntwo\r\n\r\n  \n Three ')).toEqual({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [text('One'), { type: 'hardBreak' }, text('two')] },
        { type: 'paragraph', content: [text('Three')] },
      ],
    })
  })

  it('turns <@id> into a mention and parses nothing else', () => {
    expect(
      commentBodyFromText('<@agent-frontend> the 409 body is **{ error }**, see <@u1>.'),
    ).toEqual({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            mention('agent-frontend'),
            text(' the 409 body is **{ error }**, see '),
            mention('u1'),
            text('.'),
          ],
        },
      ],
    })
    // Not an ID: left as typed.
    expect(commentBodyFromText('<@__proto__> <@a b> <@>')).toEqual(
      doc(text('<@__proto__> <@a b> <@>')),
    )
  })

  it('reads back as written through markdown, for mentions', () => {
    const body = commentBodyFromText('Over to <@agent-qa>.')
    expect(richTextToMarkdown(body)).toBe('Over to <@agent-qa>.')
  })

  it('gives the same body through either form of the input', () => {
    const fromText = commentBodyInputSchema.parse('Hi <@u1>')
    expect(commentBodyInputSchema.parse(doc(text('Hi '), mention('u1')))).toEqual(fromText)
    expect(commentBodyInputSchema.safeParse('   ').success).toBe(false)
    expect(commentBodyInputSchema.safeParse('a\u0000b').success).toBe(false)
    expect(commentBodyInputSchema.safeParse('x'.repeat(COMMENT_MAX_BYTES + 1)).success).toBe(false)
  })
})

describe('comment requests (D93, D94)', () => {
  it('create takes a body and an optional mutation ID, never a cause', () => {
    expect(createCommentSchema.safeParse({ body: 'Hi' }).success).toBe(true)
    const id = '6f1c2a5e-8a8d-4f8e-9b8a-2b6a1c3d4e5f'
    expect(createCommentSchema.parse({ body: 'Hi', clientMutationId: id }).clientMutationId).toBe(
      id,
    )
    expect(createCommentSchema.safeParse({ body: 'Hi', cause: { note: 'x' } }).success).toBe(false)
  })

  it('edit takes a body only; delete an optional cause only', () => {
    expect(editCommentSchema.safeParse({ body: 'Hi' }).success).toBe(true)
    expect(editCommentSchema.safeParse({ body: 'Hi', version: 1 }).success).toBe(false)
    expect(
      editCommentSchema.safeParse({
        body: 'Hi',
        clientMutationId: '6f1c2a5e-8a8d-4f8e-9b8a-2b6a1c3d4e5f',
      }).success,
    ).toBe(false)
    expect(deleteCommentBodySchema.parse({})).toEqual({})
    expect(deleteCommentBodySchema.parse({ cause: { note: ' spam ' } })).toEqual({
      cause: { note: 'spam' },
    })
    expect(
      deleteCommentBodySchema.safeParse({
        clientMutationId: '6f1c2a5e-8a8d-4f8e-9b8a-2b6a1c3d4e5f',
      }).success,
    ).toBe(false)
  })

  it('pages comments with a bounded limit', () => {
    expect(commentPageQuerySchema.parse({})).toEqual({ limit: 50 })
    expect(commentPageQuerySchema.safeParse({ limit: '101' }).success).toBe(false)
  })
})

describe('the comment shape (D94, D96)', () => {
  it('reads a live comment and a tombstone', () => {
    expect(commentSchema.parse(comment)).toEqual(comment)
    const tombstone: Comment = {
      ...comment,
      body: null,
      markdown: null,
      deletedAt: '2026-12-02T11:00:00.000Z',
      deletedBy: 'u-hub-admin',
      reactions: [],
    }
    expect(commentSchema.parse(tombstone)).toEqual(tombstone)
  })

  it('has the two reaction kinds, and nobody reacts with an unknown one', () => {
    expect(REACTION_KINDS).toEqual(['agree', 'seen'])
    expect(reactionKindSchema.safeParse('heart').success).toBe(false)
    expect(
      commentSchema.safeParse({ ...comment, reactions: [{ kind: 'agree', by: [] }] }).success,
    ).toBe(false)
  })

  it('is a second kind of change on the feed and on /changes, absent when there are none', () => {
    const change = { seq: 9, hubId: 'h1', itemId: 'i1', commentId: 'c1', comment }
    expect(commentChangeSchema.parse(change)).toEqual(change)
    expect(commentChangeSchema.parse({ ...change, comment: null }).comment).toBeNull()
    expect(changesPageSchema.parse({ changes: [], seq: 9, more: false })).toEqual({
      changes: [],
      seq: 9,
      more: false,
    })
    expect(
      changesPageSchema.parse({ changes: [], comments: [change], seq: 9, more: false }).comments,
    ).toHaveLength(1)
    expect(
      changesMessageSchema.safeParse({
        type: 'changes',
        seq: 9,
        hubIds: ['h1'],
        changes: [],
        comments: [change],
      }).success,
    ).toBe(true)
    // Feed changes name nobody (D106).
    expect(commentChangeSchema.safeParse({ ...change, principals: [] }).success).toBe(false)
  })
})

describe('mentions and activity (D97, D99)', () => {
  const principals = [{ id: 'agent-qa', name: 'qa', kind: 'agent' }]

  it('lists mentions after a sequence number, digits only', () => {
    expect(mentionsQuerySchema.parse({ after: '0' })).toEqual({ after: 0, limit: 50 })
    expect(mentionsQuerySchema.safeParse({ after: '' }).success).toBe(false)
    expect(mentionsQuerySchema.safeParse({ after: '1', limit: '201' }).success).toBe(false)
    const page = { mentions: [{ seq: 7, comment }], seq: 9, more: false, principals }
    expect(mentionsPageSchema.parse(page)).toEqual(page)
  })

  it('reads include as a comma list, both kinds by default', () => {
    expect(activityQuerySchema.parse({}).include).toEqual(['revisions', 'comments'])
    expect(activityQuerySchema.parse({ include: 'revisions' }).include).toEqual(['revisions'])
    expect(activityQuerySchema.safeParse({ include: 'revisions,revisions' }).success).toBe(false)
    expect(activityQuerySchema.safeParse({ include: 'items' }).success).toBe(false)
    expect(activityQuerySchema.safeParse({ include: '' }).success).toBe(false)
  })

  it('holds revisions and comments as one kind of entry each', () => {
    const revision = {
      kind: 'revision',
      seq: 6,
      version: 2,
      op: 'update',
      actor: 'agent-backend',
      at: '2026-12-02T10:00:00.000Z',
      cause: { note: '[backend] Claimed.' },
      patch: { op: 'update', values: { stage: 'in-progress' } },
    }
    expect(activityEntrySchema.parse(revision)).toEqual(revision)
    expect(activityEntrySchema.parse({ ...revision, patch: null, unreadable: true })).toMatchObject(
      { unreadable: true },
    )
    expect(activityEntrySchema.parse({ kind: 'comment', comment })).toEqual({
      kind: 'comment',
      comment,
    })
    expect(activityEntrySchema.safeParse({ ...revision, kind: 'comment' }).success).toBe(false)
  })
})

describe('names (D106)', () => {
  it('the single-item read may name principals, and nothing else carries a member list', () => {
    const read = {
      workspaceId: 'w1',
      id: 'i1',
      hubId: 'h1',
      folderId: 'f1',
      seqId: 1,
      values: {},
      version: 1,
      updatedAt: '2026-12-02T10:00:00.000Z',
      updatedBy: 'agent-backend',
      seq: 3,
    }
    expect(itemReadSchema.parse(read)).toEqual(read)
    const named = { ...read, principals: [{ id: 'agent-backend', name: 'backend', kind: 'agent' }] }
    expect(itemReadSchema.parse(named)).toEqual(named)
    expect(
      itemReadSchema.safeParse({
        ...read,
        principals: [{ id: 'u1', name: 'Sara', kind: 'user', workspaceRole: 'owner' }],
      }).success,
    ).toBe(false)
  })

  it(`names at most ${String(MAX_PRINCIPAL_REFS)} principals, and a block holds at most ${String(MAX_ENTRY_BLOCK_LIMIT)} entries`, () => {
    const refs = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ id: `p${String(i)}`, name: 'P', kind: 'user' }))
    const page = { items: [], nextCursor: null, seq: 1 }
    expect(
      commentPageSchema.safeParse({ ...page, principals: refs(MAX_PRINCIPAL_REFS) }).success,
    ).toBe(true)
    expect(
      commentPageSchema.safeParse({ ...page, principals: refs(MAX_PRINCIPAL_REFS + 1) }).success,
    ).toBe(false)
    const block = (n: number) => ({
      kind: 'comments',
      item: null,
      comments: Array.from({ length: n }, () => comment),
      more: false,
      principals: [],
    })
    expect(commentsBlockDataSchema.safeParse(block(MAX_ENTRY_BLOCK_LIMIT)).success).toBe(true)
    expect(commentsBlockDataSchema.safeParse(block(MAX_ENTRY_BLOCK_LIMIT + 1)).success).toBe(false)
  })

  it('has error codes for an invalid mention and a deleted comment', () => {
    expect(API_ERROR_CODES).toEqual(expect.arrayContaining(['invalid_mention', 'deleted']))
  })
})

describe('the description attribute (D101)', () => {
  const hub = {
    workspaceId: 'w1',
    id: 'h1',
    hubId: 'h1',
    parentId: null,
    name: 'Build',
    color: 'blue',
    idPrefix: 'BLD',
    itemCount: 0,
    version: 0,
    titleAttributeId: 'title',
  }

  it('is absent on a hub without one, and set by hub settings', () => {
    expect(hubSchema.parse(hub)).toEqual(hub)
    expect(hubSchema.parse({ ...hub, descriptionAttributeId: 'desc' }).descriptionAttributeId).toBe(
      'desc',
    )
    expect(hubSchema.safeParse({ ...hub, descriptionAttributeId: null }).success).toBe(false)
    expect(updateHubSchema.parse({ version: 0, descriptionAttributeId: null })).toEqual({
      version: 0,
      descriptionAttributeId: null,
    })
    expect(updateHubSchema.safeParse({ version: 0 }).success).toBe(false)
  })

  const template = (descriptionAttributeId?: string): HubTemplateInput => ({
    format: HUB_TEMPLATE_FORMAT,
    version: 1,
    hub: {
      id: 'h1',
      name: 'Build',
      color: 'blue',
      idPrefix: 'BLD',
      titleAttributeId: 'title',
      ...(descriptionAttributeId !== undefined && { descriptionAttributeId }),
      attributes: [{ attributeId: 'title' }, { attributeId: 'desc' }],
    },
    folders: [],
    attributes: [
      { id: 'title', name: 'Title', type: 'text', config: {} },
      { id: 'desc', name: 'Description', type: 'rich_text', config: {} },
    ],
    views: [],
  })

  it('travels in a hub template, naming one of its rich text attributes', () => {
    const ok = checkHubTemplate(template('desc'))
    expect(ok.ok && ok.template.hub.descriptionAttributeId).toBe('desc')
    // Templates from before M6 have none.
    expect(checkHubTemplate(template()).ok).toBe(true)
    const errors = (id: string) => {
      const r = checkHubTemplate(template(id))
      return r.ok ? [] : r.errors
    }
    expect(errors('title')).toEqual([
      {
        path: 'hub.descriptionAttributeId',
        message: '"title" must be a rich text attribute of the template',
      },
    ])
    expect(errors('gone').map((e) => e.path)).toEqual(['hub.descriptionAttributeId'])
  })
})

describe('the M6 blocks (D101)', () => {
  const binding = { by: 'item', folderId: 'tasks', itemId: 'i1' }

  it('are data blocks bound to one item, with bounded configs', () => {
    for (const def of Object.values(M6_BLOCK_TYPES)) {
      expect(def).toMatchObject({ category: 'data', children: [], root: false, bindings: ['item'] })
    }
    expect(commentsBlockConfigSchema.parse({ binding })).toEqual({
      binding: { ...binding, by: 'item' },
      composer: true,
      limit: 20,
    })
    expect(activityBlockConfigSchema.parse({ binding }).include).toEqual(['revisions', 'comments'])
    expect(activityBlockConfigSchema.safeParse({ binding, include: [] }).success).toBe(false)
    for (const limit of [4, 51]) {
      expect(commentsBlockConfigSchema.safeParse({ binding, limit }).success).toBe(false)
      expect(activityBlockConfigSchema.safeParse({ binding, limit }).success).toBe(false)
    }
    expect(documentBlockConfigSchema.safeParse({ binding }).success).toBe(false)
  })

  it("check that a document block's attribute is a rich text attribute of the folder", () => {
    const attr = (id: string, type: 'text' | 'rich_text'): Attribute => ({
      workspaceId: 'w1',
      id,
      hubId: 'h1',
      name: id,
      type,
      indexed: false,
      version: 0,
      config: {},
    })
    const attrs = [attr('title', 'text'), attr('desc', 'rich_text')]
    const block = (attribute: string): M6Block => ({
      id: 'b1',
      type: 'document',
      config: documentBlockConfigSchema.parse({ binding, attribute }),
    })
    expect(checkEntryBlock(block('desc'), attrs)).toEqual([])
    expect(checkEntryBlock(block('title'), attrs)).toEqual([
      { path: 'config.attribute', message: 'Attribute "title" is a text attribute, not rich_text' },
    ])
    expect(checkEntryBlock(block('gone'), attrs)[0]?.message).toMatch(/not an attribute/)
    const comments: M6Block = {
      id: 'b2',
      type: 'comments',
      config: commentsBlockConfigSchema.parse({ binding }),
    }
    expect(checkEntryBlock(comments, [])).toEqual([])
  })
})

describe('the comment MCP tools (D103, D88 amended)', () => {
  const ok = (name: (typeof MCP_M6_TOOLS)[number], args: unknown) =>
    MCP_TOOLS[name].input.safeParse(args).success

  it('take a body as a string or a document', () => {
    expect(ok('add_comment', { itemId: 'i1', body: 'Over to <@agent-qa>' })).toBe(true)
    expect(ok('add_comment', { itemId: 'i1', body: doc(text('Hi')) })).toBe(true)
    expect(ok('add_comment', { itemId: 'i1', body: 3 })).toBe(false)
    expect(ok('edit_comment', { commentId: 'c1', body: 'Fixed' })).toBe(true)
    expect(ok('react', { commentId: 'c1', kind: 'agree' })).toBe(true)
    expect(ok('react', { commentId: 'c1', kind: 'heart' })).toBe(false)
    expect(ok('get_activity', { itemId: 'i1', include: ['comments'] })).toBe(true)
    expect(ok('list_mentions', { after: 0 })).toBe(true)
    expect(ok('list_mentions', { after: '0' })).toBe(false)
  })

  it('give a mutation ID to add_comment only, and a cause to delete_comment only', () => {
    const takes = (name: (typeof MCP_M6_TOOLS)[number], key: string) =>
      key in MCP_TOOLS[name].input.shape
    expect(MCP_M6_TOOLS.filter((n) => takes(n, 'clientMutationId'))).toEqual(['add_comment'])
    expect(MCP_M6_TOOLS.filter((n) => takes(n, 'cause'))).toEqual(['delete_comment'])
  })

  it('annotate reads, the destructive delete and the idempotent reactions', () => {
    const reads = MCP_M6_TOOLS.filter((n) => MCP_TOOLS[n].annotations.readOnlyHint)
    expect(reads).toEqual(['list_comments', 'get_activity', 'list_mentions'])
    expect(MCP_TOOLS.delete_comment.annotations.destructiveHint).toBe(true)
    expect(MCP_TOOLS.add_comment.annotations.destructiveHint).toBe(false)
    expect(MCP_TOOLS.react.annotations.idempotentHint).toBe(true)
    expect(MCP_TOOLS.unreact.annotations.idempotentHint).toBe(true)
  })
})
