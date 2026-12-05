import {
  attributeSchema,
  hubDescriptionSchema,
  hubListEntrySchema,
  itemWriteResultSchema,
  type Attribute,
  type ItemWriteResult,
} from '@16bit/core'
import type { APIResponse } from '@playwright/test'
import { expectStatus, uniqueHubName, uniquePrefix, type Client } from './roles.ts'

// What the M7-09 coverage specs share (BLD-67): a hub of the test's own with one attribute of
// each kind they need, and an item write that keeps the workspace `seq` it answered with.

export interface GapHub {
  id: string
  name: string
  prefix: string
  attr: {
    title: string
    notes: string
    /** Select, indexed: todo, doing, done. */
    stage: string
    /** Multi-select, not indexed: red, green, blue. */
    tags: string
    /** Relation to the hub itself, several items. */
    links: string
    /** The claim pair D91 asks for. */
    by: string
    at: string
  }
}

export async function created<T>(res: Promise<APIResponse>, schema: { parse(v: unknown): T }) {
  const r = await res
  await expectStatus(r, 201)
  return schema.parse(await r.json())
}

export async function hubVersion(client: Client, hubId: string): Promise<number> {
  const res = await client.get(`/hubs/${hubId}`)
  await expectStatus(res, 200)
  return hubDescriptionSchema.parse(await res.json()).hub.version
}

/** Adds an attribute to the hub and returns it; `show` puts it on the hub's root folder later. */
export function addAttribute(
  owner: Client,
  hubId: string,
  body: Record<string, unknown>,
): Promise<Attribute> {
  return created(owner.post(`/hubs/${hubId}/attributes`, body), attributeSchema)
}

/** Shows these attributes on the folder, in this order. */
export async function show(owner: Client, folderId: string, hubId: string, ids: string[]) {
  await expectStatus(
    await owner.put(`/folders/${folderId}/attributes`, {
      version: await hubVersion(owner, hubId),
      attributes: ids.map((attributeId) => ({ attributeId })),
    }),
    200,
  )
}

/** A new hub with Title, Notes, Stage, Tags, Links and the claim pair, all on its root folder. */
export async function gapHub(owner: Client, label: string): Promise<GapHub> {
  const name = uniqueHubName(label)
  const prefix = uniquePrefix()
  const hub = await created(
    owner.post('/hubs', { name, color: 'teal', idPrefix: prefix }),
    hubListEntrySchema,
  )
  const attr = (body: Record<string, unknown>) => addAttribute(owner, hub.id, body)
  const title = await attr({ name: 'Title', type: 'text', config: {} })
  const notes = await attr({ name: 'Notes', type: 'text', config: {} })
  const stage = await attr({
    name: 'Stage',
    type: 'select',
    indexed: true,
    config: {
      options: [
        { id: 'todo', label: 'To do', color: 'blue' },
        { id: 'doing', label: 'In progress', color: 'amber' },
        { id: 'done', label: 'Done', color: 'green' },
      ],
    },
  })
  const tags = await attr({
    name: 'Tags',
    type: 'multi_select',
    config: {
      options: [
        { id: 'red', label: 'Red', color: 'red' },
        { id: 'green', label: 'Green', color: 'green' },
        { id: 'blue', label: 'Blue', color: 'blue' },
      ],
    },
  })
  const links = await attr({
    name: 'Links',
    type: 'relation',
    config: { targetHubId: hub.id, multiple: true },
  })
  const by = await attr({
    name: 'Claimed by',
    type: 'actor',
    indexed: true,
    config: { multiple: false },
  })
  const at = await attr({
    name: 'Claimed at',
    type: 'date',
    config: { includeTime: true, freshFor: 'PT2H' },
  })
  const all = [title, notes, stage, tags, links, by, at]
  await show(
    owner,
    hub.id,
    hub.id,
    all.map((a) => a.id),
  )
  await expectStatus(
    await owner.patch(`/hubs/${hub.id}`, {
      version: await hubVersion(owner, hub.id),
      titleAttributeId: title.id,
    }),
    200,
  )
  return {
    id: hub.id,
    name,
    prefix,
    attr: {
      title: title.id,
      notes: notes.id,
      stage: stage.id,
      tags: tags.id,
      links: links.id,
      by: by.id,
      at: at.id,
    },
  }
}

/** `POST /items`, keeping the `seq` the write answered with. */
export function createItem(
  client: Client,
  body: Record<string, unknown> & { folderId: string },
): Promise<ItemWriteResult> {
  return created(client.post('/items', body), itemWriteResultSchema)
}

/** `PATCH /items/:id` that must answer 200, keeping the `seq`. */
export async function patchItem(
  client: Client,
  item: { id: string; version: number },
  body: Record<string, unknown>,
): Promise<ItemWriteResult> {
  const res = await client.patch(`/items/${encodeURIComponent(item.id)}`, {
    version: item.version,
    ...body,
  })
  await expectStatus(res, 200)
  return itemWriteResultSchema.parse(await res.json())
}

/** The by-key path of a hub, the key URL-encoded as one segment. */
export function byKey(hubId: string, key: string): string {
  return `/hubs/${hubId}/items/by-key/${encodeURIComponent(key)}`
}
