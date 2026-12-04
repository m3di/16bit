import {
  attributeUsageSchema,
  hubDescriptionSchema,
  searchResultSchema,
  type SearchResult,
} from '@16bit/core'
import { createItem, gapHub, patchItem } from './support/gap-hub.ts'
import { expect, expectStatus, test, type Client } from './support/roles.ts'

// M7-09 (BLD-67): hub search (D70) and attribute usage (#141, D51) over HTTP. The web app has
// no search box yet; when it gets one, its spec goes here too. The options editor's counts are
// checked in the browser by hub-settings.spec.ts; this covers the route under it.

async function search(client: Client, hubId: string, qs: string): Promise<SearchResult> {
  const res = await client.get(`/hubs/${hubId}/search?${qs}`)
  await expectStatus(res, 200)
  return searchResultSchema.parse(await res.json())
}

test('search finds words in titles and text attributes, titles first, ignoring case, with % and _ as plain characters', async ({
  as,
  agentKey,
  invite,
}) => {
  const owner = as('owner')
  const hub = await gapHub(owner, 'search')
  const { attr } = hub
  // A word no other test writes, so the hub's matches are exactly these.
  const word = `Zebra${crypto.randomUUID().slice(0, 6)}`
  const inNotes = await createItem(owner, {
    folderId: hub.id,
    values: { [attr.title]: 'plain title', [attr.notes]: `see ${word.toUpperCase()} here` },
  })
  const inTitle = await createItem(owner, {
    folderId: hub.id,
    values: { [attr.title]: `About ${word.toLowerCase()} at 50% off` },
  })
  await createItem(owner, { folderId: hub.id, values: { [attr.title]: 'nothing to see' } })

  const q = encodeURIComponent(word)
  const found = await search(owner, hub.id, `q=${q}`)
  // The title match ranks first, though the other item matched too (in Notes).
  expect(found.items.map((i) => i.id)).toEqual([inTitle.id, inNotes.id])
  expect(found.nextCursor).toBeNull()

  // `%` and `_` match themselves, not any characters.
  const percent = await search(owner, hub.id, `q=${encodeURIComponent('50% off')}`)
  expect(percent.items.map((i) => i.id)).toEqual([inTitle.id])
  const underscore = await search(owner, hub.id, `q=${encodeURIComponent(`${word}_`)}`)
  expect(underscore.items).toEqual([])
  // Leading and trailing spaces are trimmed off the words.
  const padded = await search(owner, hub.id, `q=${encodeURIComponent(`  ${word}  `)}`)
  expect(padded.items).toHaveLength(2)

  // One per page: the cursor carries on in the same order, and the last page says so.
  const first = await search(owner, hub.id, `q=${q}&limit=1`)
  expect(first.items.map((i) => i.id)).toEqual([inTitle.id])
  expect(first.nextCursor).not.toBeNull()
  const second = await search(
    owner,
    hub.id,
    `q=${q}&limit=1&cursor=${encodeURIComponent(first.nextCursor ?? '')}`,
  )
  expect(second.items.map((i) => i.id)).toEqual([inNotes.id])

  // A change shows in the next search: the Notes match is edited away.
  await patchItem(owner, inNotes, { values: { [attr.notes]: 'no longer' } })
  expect((await search(owner, hub.id, `q=${q}`)).items.map((i) => i.id)).toEqual([inTitle.id])

  // A viewer may search; a person with no grant, and another hub's key, get 404 as if there
  // were no hub; an agent key of the hub may search it.
  const viewer = await invite('member')
  await expectStatus(
    await owner.put(`/hubs/${hub.id}/grants/${viewer.principalId}`, { hubRole: 'viewer' }),
    200,
  )
  expect((await search(viewer.client, hub.id, `q=${q}`)).items).toHaveLength(1)
  await expectStatus(await as('ivy').get(`/hubs/${hub.id}/search?q=${q}`), 404)
  const own = await agentKey({ hubId: hub.id, hubRole: 'viewer' })
  expect((await search(own.client, hub.id, `q=${q}`)).items).toHaveLength(1)
  const otherHub = await gapHub(owner, 'search elsewhere')
  const elsewhere = await agentKey({ hubId: otherHub.id, hubRole: 'viewer' })
  await expectStatus(await elsewhere.client.get(`/hubs/${hub.id}/search?q=${q}`), 404)

  // The words are checked: too short (after trimming), too long, missing, limits out of range.
  for (const qs of [
    'q=a',
    `q=${encodeURIComponent(' a ')}`,
    `q=${'x'.repeat(201)}`,
    '',
    `q=${q}&limit=0`,
    `q=${q}&limit=51`,
    `q=${q}&cursor=not-a-cursor`,
  ]) {
    await expectStatus(await owner.get(`/hubs/${hub.id}/search?${qs}`), 400)
  }
})

test('attribute usage counts items per option, zero included, for hub admins only', async ({
  as,
  invite,
}) => {
  const owner = as('owner')
  const hub = await gapHub(owner, 'usage')
  const { attr } = hub
  const one = await createItem(owner, {
    folderId: hub.id,
    values: { [attr.stage]: 'doing', [attr.tags]: ['red', 'green'] },
  })
  await createItem(owner, {
    folderId: hub.id,
    values: { [attr.stage]: 'doing', [attr.tags]: ['green'] },
  })
  await createItem(owner, { folderId: hub.id, values: { [attr.stage]: 'done' } })
  await createItem(owner, { folderId: hub.id, values: {} })

  const usage = async (client: Client, attributeId: string) => {
    const res = await client.get(`/attributes/${attributeId}/usage`)
    await expectStatus(res, 200)
    return attributeUsageSchema.parse(await res.json())
  }
  const counts = (u: { options: { optionId: string; items: number }[] }) =>
    u.options.map((o) => `${o.optionId}:${String(o.items)}`)

  // Stage is indexed, Tags is not: both read the same way, in option order.
  const stage = await usage(owner, attr.stage)
  expect(counts(stage)).toEqual(['todo:0', 'doing:2', 'done:1'])
  // A multi-select counts an item under each option it holds, so these don't add up.
  expect(counts(await usage(owner, attr.tags))).toEqual(['red:1', 'green:2', 'blue:0'])

  // `version` is the attribute's, so a client can tell which option set the counts are for.
  const described = await owner.get(`/hubs/${hub.id}`)
  await expectStatus(described, 200)
  const { attributes } = hubDescriptionSchema.parse(await described.json())
  expect(stage.version).toBe(attributes.find((a) => a.id === attr.stage)?.version)

  // An item is moved to another option; the next read counts it where it is now.
  await patchItem(owner, one, { values: { [attr.stage]: 'todo', [attr.tags]: null } })
  expect(counts(await usage(owner, attr.stage))).toEqual(['todo:1', 'doing:1', 'done:1'])
  expect(counts(await usage(owner, attr.tags))).toEqual(['red:0', 'green:1', 'blue:0'])

  // Only for attributes with options.
  await expectStatus(await owner.get(`/attributes/${attr.title}/usage`), 400)
  await expectStatus(await owner.get(`/attributes/no-such-attribute/usage`), 404)

  // It is for the options editor: an editor of the hub may not, and someone with no grant
  // finds nothing there.
  const editor = await invite('member')
  await expectStatus(
    await owner.put(`/hubs/${hub.id}/grants/${editor.principalId}`, { hubRole: 'editor' }),
    200,
  )
  await expectStatus(await editor.client.get(`/attributes/${attr.stage}/usage`), 403)
  await expectStatus(await as('ivy').get(`/attributes/${attr.stage}/usage`), 404)
})
