import { randomUUID } from 'node:crypto'
import {
  can,
  checkHubTemplate,
  checkViewTree,
  idSchema,
  importHubTemplateSchema,
  MAX_FOLDER_ATTRIBUTES,
  MAX_HUB_TEMPLATE_BYTES,
  MAX_TEMPLATE_ATTRIBUTES,
  MAX_TEMPLATE_FOLDERS,
  MAX_VIEW_BYTES,
  parseViewTree,
  viewTreeBytes,
  HUB_TEMPLATE_FORMAT,
  HUB_TEMPLATE_VERSION,
  type Attribute,
  type Block,
  type Filter,
  type HubListEntry,
  type HubTemplate,
  type ItemBinding,
  type Measure,
  type QueryError,
  type SetBinding,
  type Subject,
  type TemplateAttribute,
  type TemplateFolder,
  type ViewTree,
} from '@16bit/core'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { sql, type Kysely, type Transaction } from 'kysely'
import { z } from 'zod'
import { checkHub } from './access.ts'
import type { Database } from './db/database.ts'
import { withScope } from './db/scope.ts'
import { enforce, HttpError, notFound, parse } from './http.ts'
import { toAttribute, toFolder } from './mappers.ts'
import { createHub } from './members.ts'

// Hub templates (D71, #211): `GET /hubs/:hubId/template` exports a hub's folders, attributes and
// root views, without items; `POST /hubs/import` creates a new hub from one. Contracts in
// packages/core/src/hub-template.ts.
//
// Export runs `checkHubTemplate` on what it built, the check import runs, so every export can be
// imported and a hub a template can't represent is 422 `invalid_template`. Import never merges:
// the hub, every folder and every attribute get new IDs, and every reference to them is
// rewritten (`rewriteTree` for views); option and block IDs are kept. It runs as `POST /hubs`
// (`hub.create`, `createHub`), then writes the schema rows in the same transaction, where the
// importer's new hub admin grant lets row-level security accept them.

type Db = Kysely<Database>
type Trx = Transaction<Database>

/** The import route's body: a template of up to `MAX_HUB_TEMPLATE_BYTES` and the rest (D71). */
export const IMPORT_BODY_LIMIT = MAX_HUB_TEMPLATE_BYTES + 4 * 1024

const invalidTemplate = (errors: QueryError[]) =>
  new HttpError('invalid_template', 'The template is not valid', { errors })

// ----------------------------------------------------------------------------------------
// Export

/**
 * `GET /hubs/:hubId/template` (`hub.read`), read in one snapshot. Returns the compact JSON text
 * it sends, which `checkHubTemplate` measured. Folders are listed parents first, each level by
 * name then ID; attributes by name then ID; folder attributes in their position order; views
 * in their folders' order, the hub first.
 */
export async function exportHubTemplate(
  db: Trx,
  workspaceId: string,
  me: Subject,
  hubId: string,
): Promise<string> {
  await checkHub(db, workspaceId, me, hubId, 'hub.read', 'Hub')
  const template = await readHubTemplate(db, workspaceId, hubId, { viewBytesCap: true })
  const checked = checkHubTemplate(template)
  if (!checked.ok) throw invalidTemplate(checked.errors)
  return JSON.stringify(template)
}

/**
 * The hub's template in the D71 shape and order, not run through `checkHubTemplate`: the full
 * hub export (D110, hub-export.ts) sends it as it is, a relation into another hub included.
 * The caller has checked access. 404 for a missing hub; 422 `invalid_template` naming `folders`
 * or `attributes` for a hub over `MAX_TEMPLATE_FOLDERS` or `MAX_TEMPLATE_ATTRIBUTES`, which
 * `hubTemplateSchema` can't hold; with `viewBytesCap`, 422 for views alone over
 * `MAX_HUB_TEMPLATE_BYTES`, before they are read.
 */
export async function readHubTemplate(
  db: Trx,
  workspaceId: string,
  hubId: string,
  options: { viewBytesCap: boolean },
): Promise<HubTemplate> {
  const hub = await db
    .selectFrom('folder')
    .selectAll()
    .where('workspace_id', '=', workspaceId)
    .where('id', '=', hubId)
    .where('parent_id', 'is', null)
    .executeTakeFirst()
  if (!hub) throw notFound('Hub')

  // One extra row each, which only says the hub is over the cap.
  const [folders, attributes] = await Promise.all([
    db
      .selectFrom('folder')
      .selectAll()
      .where('workspace_id', '=', workspaceId)
      .where('hub_id', '=', hubId)
      .where('parent_id', 'is not', null)
      .orderBy('name')
      .orderBy('id')
      .limit(MAX_TEMPLATE_FOLDERS + 1)
      .execute(),
    db
      .selectFrom('attribute')
      .selectAll()
      .where('workspace_id', '=', workspaceId)
      .where('hub_id', '=', hubId)
      .orderBy('name')
      .orderBy('id')
      .limit(MAX_TEMPLATE_ATTRIBUTES + 1)
      .execute(),
  ])
  const over: QueryError[] = []
  if (folders.length > MAX_TEMPLATE_FOLDERS) {
    over.push({
      path: 'folders',
      message: `A template holds at most ${String(MAX_TEMPLATE_FOLDERS)} folders besides the hub`,
    })
  }
  if (attributes.length > MAX_TEMPLATE_ATTRIBUTES) {
    over.push({
      path: 'attributes',
      message: `A template holds at most ${String(MAX_TEMPLATE_ATTRIBUTES)} attributes`,
    })
  }
  if (over.length > 0) throw invalidTemplate(over)

  // The views are most of a template, up to 128 KiB each (#333): refuse a hub whose views alone
  // are over the cap before reading them, so a viewer can't make the API load ~25 MiB of trees
  // only to refuse them. `viewBytesAtLeast` counts no more than export would send, so this
  // refuses nothing the check below accepts, and answers what that check answers.
  if (
    options.viewBytesCap &&
    (await viewBytesAtLeast(db, workspaceId, hubId)) > MAX_HUB_TEMPLATE_BYTES
  ) {
    throw invalidTemplate([{ path: '', message: TEMPLATE_TOO_BIG }])
  }
  const views = await db
    .selectFrom('view')
    .select(['folder_id', 'tree'])
    .where('workspace_id', '=', workspaceId)
    .where('hub_id', '=', hubId)
    .limit(MAX_TEMPLATE_FOLDERS + 1)
    .execute()

  const shown = await db
    .selectFrom('folder_attribute')
    .select(['folder_id', 'attribute_id', 'required'])
    .where('workspace_id', '=', workspaceId)
    .where('hub_id', '=', hubId)
    .orderBy('folder_id')
    .orderBy('position')
    .limit((MAX_TEMPLATE_FOLDERS + 1) * MAX_FOLDER_ATTRIBUTES)
    .execute()
  const shownBy = new Map<string, { attributeId: string; required: boolean }[]>()
  for (const r of shown) {
    const list = shownBy.get(r.folder_id) ?? []
    list.push({ attributeId: r.attribute_id, required: r.required })
    shownBy.set(r.folder_id, list)
  }

  // Parents first: breadth first from the hub, siblings in the order read (name, then ID).
  const children = new Map<string, typeof folders>()
  for (const f of folders) {
    const parent = f.parent_id ?? hubId
    children.set(parent, [...(children.get(parent) ?? []), f])
  }
  const ordered: TemplateFolder[] = []
  const queue = [hubId]
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    for (const f of children.get(next) ?? []) {
      ordered.push({
        id: f.id,
        parentId: next,
        name: f.name,
        color: toFolder(f).color,
        ...(f.views_only && { viewsOnly: true as const }),
        attributes: shownBy.get(f.id) ?? [],
      })
      queue.push(f.id)
    }
  }

  const position = new Map([hubId, ...ordered.map((f) => f.id)].map((id, i) => [id, i]))
  return {
    format: HUB_TEMPLATE_FORMAT,
    version: HUB_TEMPLATE_VERSION,
    hub: {
      id: hub.id,
      name: hub.name,
      color: toFolder(hub).color,
      idPrefix: hub.id_prefix,
      titleAttributeId: hub.title_attribute_id,
      ...(hub.description_attribute_id !== null && {
        descriptionAttributeId: hub.description_attribute_id,
      }),
      ...(hub.opens_on_folder_id !== null && { opensOnFolderId: hub.opens_on_folder_id }),
      attributes: shownBy.get(hub.id) ?? [],
    },
    folders: ordered,
    attributes: attributes.map((row) => templateAttribute(toAttribute(row))),
    // In the folders' order, the hub first. Upgraded to the current tree version where it
    // parses; otherwise as stored, so the check below names what is wrong with it.
    views: views
      .map((v) => {
        const parsed = parseViewTree(v.tree)
        return { folderId: v.folder_id, tree: parsed.ok ? parsed.tree : v.tree }
      })
      .sort((a, b) => (position.get(a.folderId) ?? 0) - (position.get(b.folderId) ?? 0)),
  }
}

/**
 * `checkHubTemplate`'s message for a template over `MAX_HUB_TEMPLATE_BYTES`, copied from
 * packages/core/src/hub-template.ts (exporting it would change a core contract); the export
 * test asserts the literal, so the two can't drift apart unnoticed.
 */
const TEMPLATE_TOO_BIG = `A template is at most ${String(MAX_HUB_TEMPLATE_BYTES / 1024 / 1024)} MiB`

/**
 * A lower bound on the UTF-8 bytes the hub's view trees take in the template, computed in
 * Postgres so no tree is read into the API. Not an exact size: use it only to refuse early.
 * Exported for the tests.
 *
 * Postgres prints `jsonb` with a space after every `:` and `,` separator; dropping each `": `
 * to `":` and `, ` to `,` (inside strings too, which only lowers the count) removes them. It
 * also writes numbers out in full (`1e300` as 301 digits, where JavaScript writes `1e+300`), so
 * each number counts as 1 byte, the least JavaScript writes. What is left is at most the compact
 * JSON export sends, and every tree appears whole in the template. Bounded: called once the hub
 * is within `MAX_TEMPLATE_FOLDERS`, and a folder has at most one view.
 */
export async function viewBytesAtLeast(
  db: Trx | Db,
  workspaceId: string,
  hubId: string,
): Promise<number> {
  const row = await db
    .selectFrom('view')
    .select(
      sql<string>`coalesce(sum(
        octet_length(replace(replace(tree::text, '": ', '":'), ', ', ','))
        - coalesce((
          select sum(octet_length(n::text) - 1)
          from jsonb_path_query(tree, 'strict $.** ? (@.type() == "number")') n
        ), 0)
      ), 0)`.as('bytes'),
    )
    .where('workspace_id', '=', workspaceId)
    .where('hub_id', '=', hubId)
    .executeTakeFirstOrThrow()
  return Number(row.bytes)
}

/** An attribute as a template holds it: as `POST /hubs/:hubId/attributes` takes it. */
function templateAttribute(attribute: Attribute): TemplateAttribute {
  const { id, name, type, indexed, config } = attribute
  return { id, name, type, indexed, config } as TemplateAttribute
}

// ----------------------------------------------------------------------------------------
// Import

/**
 * `POST /hubs/import`: a new hub from a template, as `POST /hubs` creates one (`hub.create`;
 * the importer becomes its hub admin). One transaction: the hub, its attributes, folders,
 * folder attributes, title attribute and opens-on, then its views, all with new hub, folder and
 * attribute IDs. 422 `invalid_template` for a template `checkHubTemplate` refuses, or a view
 * pushed over `MAX_VIEW_BYTES` by the longer new IDs or as Postgres prints it; 409
 * `prefix_taken` (D56).
 */
export async function importHubTemplate(
  trx: Trx,
  workspaceId: string,
  me: Subject,
  input: z.output<typeof importHubTemplateSchema>,
): Promise<HubListEntry> {
  // Before the template is read, so someone who may not create hubs learns nothing from it.
  enforce(can(me, 'hub.create'), 'Hub')
  const checked = checkHubTemplate(input.template)
  if (!checked.ok) throw invalidTemplate(checked.errors)
  const { template } = checked

  const hubId = randomUUID()
  const folderIds = new Map<string, string>([[template.hub.id, hubId]])
  for (const f of template.folders) folderIds.set(f.id, randomUUID())
  const attributeIds = new Map<string, string>()
  for (const a of template.attributes) attributeIds.set(a.id, randomUUID())
  const folderId = (id: string) => mapped(folderIds, id)
  const attributeId = (id: string) => mapped(attributeIds, id)

  const views = checked.views.map((v, i) => ({
    index: i,
    folderId: folderId(v.folderId),
    tree: rewriteTree(v.tree, folderId, attributeId),
  }))
  const tooBig = views
    .filter((v) => viewTreeBytes(v.tree) > MAX_VIEW_BYTES)
    .map((v) => ({
      path: `views.${String(v.index)}.tree`,
      message: `With the new hub's IDs this view is over ${String(MAX_VIEW_BYTES / 1024)} KiB`,
    }))
  if (tooBig.length > 0) throw invalidTemplate(tooBig)
  // Core counts numbers as JavaScript writes them, and Postgres prints some far longer (1e300
  // is 301 digits), so the `view_tree_size` CHECK is asked here, per view, before any write
  // (BLD-71).
  if (views.length > 0) {
    const trees = JSON.stringify(views.map((v) => v.tree))
    const { rows } = await sql<{ index: number }>`
      SELECT (t.ord - 1)::int AS index
      FROM jsonb_array_elements(${trees}::jsonb) WITH ORDINALITY AS t(tree, ord)
      WHERE octet_length(t.tree::text) > ${MAX_VIEW_BYTES}
      ORDER BY t.ord
    `.execute(trx)
    if (rows.length > 0) {
      throw invalidTemplate(
        rows.map((r) => ({
          path: `views.${String(r.index)}.tree`,
          message: `A view is at most ${String(MAX_VIEW_BYTES / 1024)} KiB`,
        })),
      )
    }
  }

  const idPrefix = input.idPrefix ?? template.hub.idPrefix
  let hub = await createHub(trx, workspaceId, me, {
    id: hubId,
    name: input.name ?? template.hub.name,
    color: input.color ?? template.hub.color,
    idPrefix,
  })

  const newAttributes = template.attributes.map((a): Attribute => {
    const attribute = { ...a, id: attributeId(a.id), workspaceId, hubId, version: 0 }
    if (attribute.type === 'relation') {
      attribute.config = { ...attribute.config, targetHubId: hubId }
    }
    return attribute
  })
  if (newAttributes.length > 0) {
    await trx
      .insertInto('attribute')
      .values(
        newAttributes.map((a) => ({
          workspace_id: workspaceId,
          id: a.id,
          hub_id: hubId,
          name: a.name,
          type: a.type,
          config: JSON.stringify(a.config),
          indexed: a.indexed,
        })),
      )
      .execute()
  }
  if (template.folders.length > 0) {
    // Parents first, as the template lists them; the parent foreign key is checked at the end
    // of the statement either way.
    await trx
      .insertInto('folder')
      .values(
        template.folders.map((f) => ({
          workspace_id: workspaceId,
          id: folderId(f.id),
          hub_id: hubId,
          parent_id: folderId(f.parentId),
          name: f.name,
          color: f.color,
          id_prefix: idPrefix,
          views_only: f.viewsOnly === true,
        })),
      )
      .execute()
  }
  const shown = [
    { folderId: hubId, attributes: template.hub.attributes },
    ...template.folders.map((f) => ({ folderId: folderId(f.id), attributes: f.attributes })),
  ].flatMap(({ folderId: id, attributes }) =>
    attributes.map((a, position) => ({
      workspace_id: workspaceId,
      hub_id: hubId,
      folder_id: id,
      attribute_id: attributeId(a.attributeId),
      position,
      required: a.required,
    })),
  )
  if (shown.length > 0) await trx.insertInto('folder_attribute').values(shown).execute()

  // No version bump: nobody has seen this hub yet, and it stays at 0 as `POST /hubs` leaves it.
  const title = template.hub.titleAttributeId
  const description = template.hub.descriptionAttributeId
  const opensOn = template.hub.opensOnFolderId
  if (title !== null || description !== undefined || opensOn !== undefined) {
    const row = await trx
      .updateTable('folder')
      .set({
        ...(title !== null && { title_attribute_id: attributeId(title) }),
        ...(description !== undefined && {
          description_attribute_id: attributeId(description),
        }),
        ...(opensOn !== undefined && { opens_on_folder_id: folderId(opensOn) }),
      })
      .where('workspace_id', '=', workspaceId)
      .where('id', '=', hubId)
      .returningAll()
      .executeTakeFirstOrThrow()
    hub = { ...toFolder(row), access: 'granted', hubRole: 'hub_admin' }
  }

  if (views.length > 0) {
    // The rewrite must have renamed every reference: the trees are checked again against the
    // new hub, and a miss is a bug here, never the caller's.
    const context = newContext(template, newAttributes, folderId, attributeId)
    for (const v of views) {
      const errors = checkViewTree(v.tree, context)
      if (errors.length > 0) {
        throw new Error(`import rewrote view ${String(v.index)} wrongly: ${errors[0]?.path ?? ''}`)
      }
    }
    await trx
      .insertInto('view')
      .values(
        views.map((v) => ({
          workspace_id: workspaceId,
          id: randomUUID(),
          hub_id: hubId,
          folder_id: v.folderId,
          tree: JSON.stringify(v.tree),
          updated_by: me.id,
        })),
      )
      .execute()
  }
  return hub
}

function mapped(ids: ReadonlyMap<string, string>, id: string): string {
  const to = ids.get(id)
  // checkHubTemplate has checked every reference, so this is a bug here.
  if (to === undefined) throw new Error(`template ID "${id}" has no new ID`)
  return to
}

/** The new hub's folders and the attributes each shows, as `checkViewTree` reads them. */
function newContext(
  template: HubTemplate,
  attributes: readonly Attribute[],
  folderId: (id: string) => string,
  attributeId: (id: string) => string,
) {
  const byId = new Map(attributes.map((a) => [a.id, a]))
  const shows = (list: readonly { attributeId: string }[]) =>
    list.flatMap((a) => byId.get(attributeId(a.attributeId)) ?? [])
  const folders = new Map<string, { viewsOnly: boolean; attributes: readonly Attribute[] }>()
  folders.set(folderId(template.hub.id), {
    viewsOnly: false,
    attributes: shows(template.hub.attributes),
  })
  for (const f of template.folders) {
    folders.set(folderId(f.id), {
      viewsOnly: f.viewsOnly === true,
      attributes: shows(f.attributes),
    })
  }
  return { folders }
}

// ----------------------------------------------------------------------------------------
// Rewriting a view tree's folder and attribute IDs

type Rename = (id: string) => string

/**
 * A copy of `tree` with every folder and attribute ID renamed: bindings' folders, filters' and
 * sorts' attributes, fields, groups, measures, board columns, date ranges. Block IDs, option
 * IDs and filter values are kept (a template's filters name no items or people). Every block
 * type is handled by name, so a new one fails to compile here until it is.
 */
export function rewriteTree(tree: ViewTree, folder: Rename, attribute: Rename): ViewTree {
  const filter = (f: Filter): Filter => {
    if ('and' in f) return { and: f.and.map(filter) }
    if ('or' in f) return { or: f.or.map(filter) }
    return { ...f, attribute: attribute(f.attribute) }
  }
  const sort = (keys: SetBinding['sort']) =>
    keys.map((k) => ({ ...k, attribute: attribute(k.attribute) }))
  const set = <B extends SetBinding>(b: B): B => ({
    ...b,
    folderId: folder(b.folderId),
    ...(b.where !== undefined && { where: filter(b.where) }),
    sort: sort(b.sort),
  })
  const item = (b: ItemBinding): ItemBinding =>
    b.by === 'item'
      ? { ...b, folderId: folder(b.folderId) }
      : { ...b, folderId: folder(b.folderId), where: filter(b.where), sort: sort(b.sort) }
  const measure = <M extends Measure>(m: M): M => ({
    ...m,
    ...(m.attribute !== undefined && { attribute: attribute(m.attribute) }),
    ...(m.where !== undefined && { where: filter(m.where) }),
  })
  const fields = <R extends { attribute: string }>(list: readonly R[]): R[] =>
    list.map((f) => ({ ...f, attribute: attribute(f.attribute) }))

  const block = (b: Block): Block => {
    const children = b.children?.map(block)
    const out = rewriteBlock(b)
    return children === undefined ? out : { ...out, children }
  }
  const rewriteBlock = (b: Block): Block => {
    switch (b.type) {
      case 'page':
      case 'section':
      case 'columns':
      case 'heading':
      case 'text':
        return b
      case 'table':
        return { ...b, config: { ...b.config, binding: set(b.config.binding) } }
      case 'list': {
        const c = b.config
        return {
          ...b,
          config: {
            ...c,
            binding: set(c.binding),
            fields: fields(c.fields),
            ...(c.groupBy !== undefined && {
              groupBy: {
                ...c.groupBy,
                attribute: attribute(c.groupBy.attribute),
                measures: c.groupBy.measures.map(measure),
              },
            }),
          },
        }
      }
      case 'board': {
        const c = b.config
        return {
          ...b,
          config: {
            ...c,
            binding: set(c.binding),
            column: { ...c.column, attribute: attribute(c.column.attribute) },
            fields: fields(c.fields),
          },
        }
      }
      case 'number': {
        const c = b.config
        if (c.kind === 'aggregate') {
          return {
            ...b,
            config: {
              ...c,
              binding: set(c.binding),
              value: measure(c.value),
              ...(c.total !== undefined && { total: measure(c.total) }),
            },
          }
        }
        return {
          ...b,
          config: {
            ...c,
            binding: item(c.binding),
            start: attribute(c.start),
            end: attribute(c.end),
          },
        }
      }
      case 'chart': {
        const c = b.config
        if (c.kind === 'bars') {
          return {
            ...b,
            config: {
              ...c,
              binding: set(c.binding),
              groupBy: { ...c.groupBy, attribute: attribute(c.groupBy.attribute) },
              measures: c.measures.map(measure),
            },
          }
        }
        return {
          ...b,
          config: {
            ...c,
            binding: set(c.binding),
            range: {
              ...c.range,
              start: attribute(c.range.start),
              end: attribute(c.range.end),
            },
            doneOn: attribute(c.doneOn),
            ...(c.points !== undefined && { points: attribute(c.points) }),
          },
        }
      }
      case 'fields':
        return {
          ...b,
          config: {
            ...b.config,
            binding: item(b.config.binding),
            fields: b.config.fields.map(attribute),
          },
        }
      case 'document':
        return {
          ...b,
          config: {
            ...b.config,
            binding: item(b.config.binding),
            attribute: attribute(b.config.attribute),
          },
        }
      case 'comments':
      case 'activity':
        return { ...b, config: { ...b.config, binding: item(b.config.binding) } } as Block
      default: {
        const never: never = b
        throw new Error(`no ID rewrite for block ${JSON.stringify(never)}`)
      }
    }
  }
  return { ...tree, root: block(tree.root) }
}

// ----------------------------------------------------------------------------------------
// Routes

const hubParams = z.object({ workspaceId: idSchema, hubId: idSchema })
const workspaceParams = z.object({ workspaceId: idSchema })

/** Registers the template routes in the workspace scope (`/v1/workspaces/:workspaceId`). */
export function registerHubTemplateRoutes(ws: FastifyInstance, db: Db): void {
  const scope = (request: FastifyRequest, workspaceId: string) => ({
    workspaceId,
    principalId: request.principal.id,
  })

  ws.get('/hubs/:hubId/template', async (request, reply) => {
    const { workspaceId, hubId } = parse(hubParams, request.params)
    const text = await withScope(
      db,
      scope(request, workspaceId),
      (trx) => exportHubTemplate(trx, workspaceId, request.principal, hubId),
      { snapshot: true },
    )
    return reply.type('application/json; charset=utf-8').send(text)
  })

  ws.post('/hubs/import', { bodyLimit: IMPORT_BODY_LIMIT }, async (request, reply) => {
    const { workspaceId } = parse(workspaceParams, request.params)
    const body = parse(importHubTemplateSchema, request.body)
    const hub = await withScope(db, scope(request, workspaceId), (trx) =>
      importHubTemplate(trx, workspaceId, request.principal, body),
    )
    return reply.status(201).send(hub)
  })
}
