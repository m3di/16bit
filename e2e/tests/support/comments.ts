import {
  commentPageSchema,
  commentWriteResultSchema,
  hubDescriptionSchema,
  type Comment,
  type HubDescription,
  type HubRole,
} from '@16bit/core'
import type { Locator, Page } from '@playwright/test'
import { expect, expectStatus, WS, type Client, type Invited } from './roles.ts'

// What the comment specs share (item-comments, m6-exit, roles/comments): the API calls that set
// a test up, and the item page's comment sections as a person finds them, by role and name.

/** M3's live check: a change shows up in another browser within 2 s. */
export const LIVE = { timeout: 2_000 }

export async function describeHub(client: Client, hubId: string): Promise<HubDescription> {
  const res = await client.get(`/hubs/${hubId}`)
  await expectStatus(res, 200)
  return hubDescriptionSchema.parse(await res.json())
}

export async function grant(owner: Client, hubId: string, principalId: string, hubRole: HubRole) {
  await expectStatus(await owner.put(`/hubs/${hubId}/grants/${principalId}`, { hubRole }), 200)
}

/** Someone new with `hubRole` on the hub. */
export async function personOn(
  owner: Client,
  hubId: string,
  hubRole: HubRole,
  invite: (role: 'member') => Promise<Invited>,
): Promise<Invited> {
  const person = await invite('member')
  await grant(owner, hubId, person.principalId, hubRole)
  return person
}

/** A rich text document of one paragraph. */
export const doc = (text: string) => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
})

export async function postComment(client: Client, itemId: string, body: string): Promise<Comment> {
  const res = await client.post(`/items/${itemId}/comments`, { body })
  await expectStatus(res, 201)
  return commentWriteResultSchema.parse(await res.json()).comment
}

export async function commentsOf(client: Client, itemId: string): Promise<Comment[]> {
  const res = await client.get(`/items/${itemId}/comments?limit=100`)
  await expectStatus(res, 200)
  return commentPageSchema.parse(await res.json()).items
}

export const itemPath = (id: string) => `/w/${WS}/items/${id}`

export const descriptionOf = (page: Page) => page.getByRole('region', { name: 'Description' })
export const commentsOn = (page: Page) =>
  page.getByRole('region', { name: 'Comments', exact: true })
export const detailsOf = (page: Page) => page.getByRole('complementary', { name: 'Details' })
export const composerOf = (page: Page) =>
  commentsOn(page).getByRole('textbox', { name: 'Add a comment' })
export const commentButton = (page: Page) =>
  commentsOn(page).getByRole('button', { name: 'Comment', exact: true })
export const commentBy = (page: Page, name: string) =>
  commentsOn(page).getByRole('article', { name: `Comment by ${name}` })
export const menuOf = (comment: Locator, name: string) =>
  comment.getByRole('button', { name: `Actions for the comment by ${name}` })
export const anyMenu = (scope: Locator) =>
  scope.getByRole('button', { name: /^Actions for the comment/ })

/**
 * The frames the page's feed receives. `live` resolves once it has answered its first
 * subscribe, so the page is live. Call before the page opens.
 */
export function recordFeed(page: Page): { live: Promise<void>; frames: string[] } {
  const frames: string[] = []
  let markLive: () => void = () => undefined
  const live = new Promise<void>((resolve) => {
    markLive = resolve
  })
  page.on('websocket', (ws) => {
    if (!ws.url().endsWith('/feed')) return
    ws.on('framereceived', (frame) => {
      const payload = String(frame.payload)
      frames.push(payload)
      if (payload.includes('"type":"changes"')) markLive()
    })
  })
  return { live, frames }
}

/** Types `@query` where the caret is, and picks the one option offered with Enter. */
export async function typeMention(page: Page, query: string, option: string | RegExp) {
  await page.keyboard.type(`@${query}`)
  const options = commentsOn(page)
    .getByRole('listbox', { name: 'Mention in Add a comment' })
    .getByRole('option')
  await expect(options).toHaveCount(1)
  await expect(options).toContainText(option)
  await page.keyboard.press('Enter')
}
