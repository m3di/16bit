import { describe, expect, it } from 'vitest'
import {
  API_ERROR_CODES,
  commentBodyFromText,
  createWebhookSchema,
  createdWebhookSchema,
  formatWebhookSignature,
  HUB_EXPORT_FORMAT,
  HUB_EXPORT_LINE_ORDER,
  HUB_TEMPLATE_FORMAT,
  hubExportLineSchema,
  MAX_WEBHOOK_FOLDERS,
  MCP_TOOLS,
  parseWebhookSignature,
  patchWebhookSchema,
  richTextToMarkdown,
  WEBHOOK_EVENTS,
  webhookEventSchema,
  webhookDeliverySchema,
  webhookSchema,
  webhookSignedPayload,
  webhookUrlSchema,
} from './index.ts'

// M7-01 (D107 to D110): the webhook and hub export contracts, and the M6 core-docs batch.

const ok = (schema: { safeParse: (v: unknown) => { success: boolean } }, v: unknown) =>
  schema.safeParse(v).success

const WEBHOOK = {
  workspaceId: 'w1',
  id: 'wh1',
  hubId: 'h1',
  url: 'https://example.com/hook',
  events: ['item.created'],
  folderIds: [],
  status: 'active',
  pausedReason: null,
  pausedAt: null,
  deliversAs: 'p1',
  createdBy: 'p1',
  createdAt: '2026-12-05T10:00:00.000Z',
  updatedAt: '2026-12-05T10:00:00.000Z',
  previousSecretUntil: null,
  version: 1,
}

const ITEM = {
  workspaceId: 'w1',
  id: 'i1',
  hubId: 'h1',
  folderId: 'f1',
  seqId: 1,
  values: {},
  version: 1,
  updatedAt: '2026-12-05T10:00:00.000Z',
  updatedBy: 'p1',
}

describe('webhook URLs (D109)', () => {
  it('takes absolute https only, without credentials or a fragment', () => {
    expect(ok(webhookUrlSchema, 'https://example.com/hook?x=1')).toBe(true)
    expect(ok(webhookUrlSchema, 'http://example.com/hook')).toBe(false)
    expect(ok(webhookUrlSchema, 'ftp://example.com/hook')).toBe(false)
    expect(ok(webhookUrlSchema, 'https://user:pw@example.com/hook')).toBe(false)
    expect(ok(webhookUrlSchema, 'https://example.com/hook#part')).toBe(false)
    expect(ok(webhookUrlSchema, `https://example.com/${'a'.repeat(2048)}`)).toBe(false)
    expect(ok(webhookUrlSchema, '/hook')).toBe(false)
  })

  it('gives the URL normalised, so the table never sees an upper-case scheme', () => {
    expect(webhookUrlSchema.parse('HTTPS://Example.COM/Hook?x=1')).toBe(
      'https://example.com/Hook?x=1',
    )
    expect(webhookUrlSchema.parse('https://example.com:443')).toBe('https://example.com/')
    expect(
      createWebhookSchema.parse({ url: 'HTTPS://example.com/hook', events: ['item.created'] }).url,
    ).toBe('https://example.com/hook')
    expect(patchWebhookSchema.parse({ version: 1, url: 'Https://example.com/hook' }).url).toBe(
      'https://example.com/hook',
    )
    // Checked again once normalised: percent-encoding can push it past 2,048 characters.
    expect(ok(webhookUrlSchema, `https://example.com/${'é'.repeat(1000)}`)).toBe(false)
  })
})

describe('webhook writes (D109)', () => {
  it('creates with distinct events and folders, all folders by default', () => {
    expect(createWebhookSchema.parse({ url: WEBHOOK.url, events: ['item.created'] })).toEqual({
      url: WEBHOOK.url,
      events: ['item.created'],
      folderIds: [],
    })
    expect(ok(createWebhookSchema, { url: WEBHOOK.url, events: [] })).toBe(false)
    expect(ok(createWebhookSchema, { url: WEBHOOK.url, events: ['item.moved'] })).toBe(false)
    expect(
      ok(createWebhookSchema, { url: WEBHOOK.url, events: ['item.created', 'item.created'] }),
    ).toBe(false)
    expect(
      ok(createWebhookSchema, { url: WEBHOOK.url, events: [...WEBHOOK_EVENTS], folderIds: ['f1'] }),
    ).toBe(true)
    expect(
      ok(createWebhookSchema, {
        url: WEBHOOK.url,
        events: ['item.created'],
        folderIds: ['f', 'f'],
      }),
    ).toBe(false)
    const tooMany = Array.from({ length: MAX_WEBHOOK_FOLDERS + 1 }, (_, i) => `f${String(i)}`)
    expect(
      ok(createWebhookSchema, { url: WEBHOOK.url, events: ['item.created'], folderIds: tooMany }),
    ).toBe(false)
    expect(
      ok(createWebhookSchema, { url: WEBHOOK.url, events: ['item.created'], secret: 'x' }),
    ).toBe(false)
  })

  it('patches at a version and changes at least one field', () => {
    expect(ok(patchWebhookSchema, { version: 1, status: 'paused' })).toBe(true)
    expect(ok(patchWebhookSchema, { version: 1 })).toBe(false)
    expect(ok(patchWebhookSchema, { status: 'paused' })).toBe(false)
    // The reason is the server's to set.
    expect(ok(patchWebhookSchema, { version: 1, pausedReason: 'manual' })).toBe(false)
  })

  it('shows the secret once, in its own format, and never on the webhook', () => {
    const secret = `whsec_${'A'.repeat(43)}`
    expect(ok(createdWebhookSchema, { webhook: WEBHOOK, secret })).toBe(true)
    expect(ok(createdWebhookSchema, { webhook: WEBHOOK, secret: '16b_x' })).toBe(false)
    expect(ok(webhookSchema, WEBHOOK)).toBe(true)
    expect(ok(webhookSchema, { ...WEBHOOK, secret })).toBe(false)
  })

  it('lists deliveries with their state and last answer', () => {
    const delivery = {
      webhookId: 'wh1',
      seq: 12,
      event: 'comment.changed',
      status: 'pending',
      attempts: 1,
      createdAt: WEBHOOK.createdAt,
      lastAttemptAt: WEBHOOK.createdAt,
      nextAttemptAt: WEBHOOK.createdAt,
      deliveredAt: null,
      responseStatus: 503,
      error: null,
    }
    expect(ok(webhookDeliverySchema, delivery)).toBe(true)
    expect(ok(webhookDeliverySchema, { ...delivery, responseStatus: 99 })).toBe(false)
    expect(ok(webhookDeliverySchema, { ...delivery, body: {} })).toBe(false)
  })

  it('names the new error codes', () => {
    expect(API_ERROR_CODES).toContain('invalid_webhook_url')
    expect(API_ERROR_CODES).toContain('limit_reached')
  })
})

describe('webhook bodies and signatures (D109)', () => {
  it('sends an item change for item events and a comment change for comment events', () => {
    const base = { webhookId: 'wh1', workspaceId: 'w1', hubId: 'h1', seq: 7 }
    const change = { seq: 7, hubId: 'h1', itemId: 'i1', item: ITEM }
    expect(ok(webhookEventSchema, { ...base, event: 'item.changed', change })).toBe(true)
    expect(
      ok(webhookEventSchema, { ...base, event: 'item.deleted', change: { ...change, item: null } }),
    ).toBe(true)
    expect(ok(webhookEventSchema, { ...base, event: 'comment.created', change })).toBe(false)
    expect(
      ok(webhookEventSchema, {
        ...base,
        event: 'comment.deleted',
        change: { seq: 7, hubId: 'h1', itemId: 'i1', commentId: 'c1', comment: null },
      }),
    ).toBe(true)
    expect(ok(webhookEventSchema, { ...base, seq: 0, event: 'item.changed', change })).toBe(false)
  })

  it('formats and parses the signature header, newest secret first', () => {
    const a = 'a'.repeat(64)
    const b = 'b'.repeat(64)
    expect(webhookSignedPayload(1765000000, '{"x":1}')).toBe('1765000000.{"x":1}')
    const header = formatWebhookSignature(1765000000, [a, b])
    expect(header).toBe(`t=1765000000,v1=${a},v1=${b}`)
    expect(parseWebhookSignature(header)).toEqual({ timestamp: 1765000000, signatures: [a, b] })
    // Unknown schemes are skipped; anything malformed is refused.
    expect(parseWebhookSignature(`t=1,v2=zz,v1=${a}`)).toEqual({ timestamp: 1, signatures: [a] })
    expect(parseWebhookSignature(`v1=${a}`)).toBeNull()
    expect(parseWebhookSignature('t=1')).toBeNull()
    expect(parseWebhookSignature(`t=1,t=2,v1=${a}`)).toBeNull()
    expect(parseWebhookSignature(`t=x,v1=${a}`)).toBeNull()
    expect(parseWebhookSignature(`t=1,v1=${a.toUpperCase()}`)).toBeNull()
    expect(parseWebhookSignature(`t=1,v1`)).toBeNull()
  })
})

describe('hub export lines (D110)', () => {
  const TEMPLATE = {
    format: HUB_TEMPLATE_FORMAT,
    version: 1,
    hub: { id: 'h1', name: 'Hub', color: 'blue', idPrefix: 'H', titleAttributeId: null },
    folders: [],
    attributes: [],
    views: [],
  }

  it('reads each kind of line', () => {
    const lines = [
      {
        type: 'header',
        format: HUB_EXPORT_FORMAT,
        version: 1,
        workspaceId: 'w1',
        hubId: 'h1',
        seq: 40,
        exportedAt: WEBHOOK.createdAt,
        exportedBy: 'p1',
      },
      { type: 'template', template: TEMPLATE },
      { type: 'item', item: ITEM },
      { type: 'link', attributeId: 'rel', sourceId: 'i1', targetId: 'i2', targetHubId: 'h1' },
      { type: 'link', attributeId: 'rel', sourceId: 'i1', targetId: 'x9', targetHubId: null },
      {
        type: 'revision',
        itemId: 'i1',
        revision: {
          seq: 3,
          version: 1,
          op: 'create',
          actor: 'p1',
          at: WEBHOOK.createdAt,
          cause: null,
          patch: { op: 'create', folderId: 'f1', values: {} },
        },
      },
      { type: 'principal', principal: { id: 'p1', name: 'Pat', kind: 'user' } },
      {
        type: 'end',
        counts: { items: 1, links: 2, revisions: 1, comments: 0, principals: 1 },
      },
    ]
    for (const line of lines) expect(ok(hubExportLineSchema, line), line.type).toBe(true)
    expect(lines.map((l) => l.type).filter((t, i, all) => all.indexOf(t) === i)).toEqual(
      HUB_EXPORT_LINE_ORDER.filter((t) => t !== 'comment'),
    )
  })

  it('refuses another format or version, and lines it does not know', () => {
    const header = {
      type: 'header',
      format: HUB_EXPORT_FORMAT,
      version: 2,
      workspaceId: 'w1',
      hubId: 'h1',
      seq: 0,
      exportedAt: WEBHOOK.createdAt,
      exportedBy: 'p1',
    }
    expect(ok(hubExportLineSchema, header)).toBe(false)
    expect(ok(hubExportLineSchema, { ...header, version: 1, format: HUB_TEMPLATE_FORMAT })).toBe(
      false,
    )
    expect(ok(hubExportLineSchema, { type: 'attachment' })).toBe(false)
  })
})

describe('the M6 core-docs batch', () => {
  it('describes search over rich text and comments, and a repeated delete_comment', () => {
    expect(MCP_TOOLS.search.description).toMatch(/rich text attributes, or live comments/)
    expect(MCP_TOOLS.delete_comment.description).toMatch(/a repeat included, is 409 `deleted`/)
  })

  it('escapes a paragraph line that Markdown would read as a heading or a list', () => {
    const md = (text: string) => richTextToMarkdown(commentBodyFromText(text))
    expect(md('# not a heading')).toBe('\\# not a heading')
    expect(md('- not a list')).toBe('\\- not a list')
    expect(md('+ not a list')).toBe('\\+ not a list')
    expect(md('---')).toBe('\\---')
    expect(md('===')).toBe('\\===')
    // A tilde fence would open a code block and swallow the rest of the comment.
    expect(md('~~~')).toBe('\\~~~')
    expect(md('~~~js\nconst x = 1')).toBe('\\~~~js  \nconst x = 1')
    expect(md('a ~~~ b')).toBe('a ~~~ b')
    expect(md('2026. A year')).toBe('2026\\. A year')
    expect(md('1) first')).toBe('1\\) first')
    // After a hard break, the next line is checked too.
    expect(md('Plan:\n- one')).toBe('Plan:  \n\\- one')
    // Only at the start of a line.
    expect(md('a - b # c 1. d')).toBe('a - b # c 1. d')
    expect(md('#hashtag')).toBe('\\#hashtag')
    expect(md('12345678901. long')).toBe('12345678901. long')
  })
})
