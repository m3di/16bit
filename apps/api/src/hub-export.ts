import { PassThrough } from 'node:stream'
import {
  can,
  HUB_EXPORT_CONTENT_TYPE,
  HUB_EXPORT_FORMAT,
  HUB_EXPORT_VERSION,
  idSchema,
  MAX_PRINCIPAL_REFS,
  type HubExportLine,
  type Subject,
} from '@16bit/core'
import type { FastifyInstance } from 'fastify'
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely'
import { z } from 'zod'
import { ownGrant } from './access.ts'
import { namedIn, toComments } from './comments.ts'
import type { CommentTable, Database, RevisionTable } from './db/database.ts'
import { withScope, workspaceSeq } from './db/scope.ts'
import { enforce, parse } from './http.ts'
import { readHubTemplate } from './hub-templates.ts'
import { toItem } from './mappers.ts'
import { principalRefs } from './principal-refs.ts'
import { REVISION_ENTRY_COLUMNS, toRevisionEntry } from './revisions.ts'

// Full hub export (#214, D110, M7-05): `GET /hubs/:hubId/export`, hub admins only (`hub.export`).
// Contracts: packages/core/src/hub-export.ts.
//
// One REPEATABLE READ READ ONLY transaction as the caller (`withScope` with `snapshot`), so every
// line is the hub at the header's `seq` and row-level security decides what is read. Access, the
// hub and its template are read before the first byte is sent, so a refusal is an ordinary JSON
// error; after that, a failure cuts the stream and the missing `end` line shows it.
//
// Nothing is held whole: every section is read in keyset pages on an index. The items come
// folder by folder in the template's folder order (hub first), by number, on
// `item_folder_number_idx`. Links, revisions and comments go through the same items again, a
// page of IDs at a time, and are read for that page on the link primary key,
// `(workspace_id, item_id, version)` and `comment_item_idx`, so each section is in item order.
//
// Revisions and comments are those of the hub's live items, as `GET /items/:itemId/revisions`
// reads them (a deleted item's history is not readable, M3). Comments go with their item.

type Trx = Transaction<Database>

/** Items per page of item IDs, and rows per page of a section read for them. */
export const EXPORT_ITEM_PAGE = 200
export const EXPORT_ROW_PAGE = 1000
/** Comments are up to 16 KiB each: fewer per page. */
export const EXPORT_COMMENT_PAGE = 200

/**
 * How long a write may wait for a slow reader to drain the stream before the export gives up,
 * so a stalled client can't hold a snapshot and a pool connection open for ever.
 */
export const EXPORT_STALL_MS = 60_000

/** Where the lines go. `start` is called once, after every refusal could have been thrown. */
export interface ExportSink {
  start(header: Extract<HubExportLine, { type: 'header' }>): void
  write(line: HubExportLine): Promise<void>
}

/**
 * Writes the hub's export to `sink`, line by line, in `HUB_EXPORT_LINE_ORDER`. Run in a
 * snapshot in the caller's scope. 404 for a hub the caller can't see, 403 below hub admin or for
 * an agent; 422 `invalid_template` for a hub `hubTemplateSchema` can't hold (over 200 folders
 * or attributes). All before `start`.
 */
export async function writeHubExport(
  trx: Trx,
  workspaceId: string,
  me: Subject,
  hubId: string,
  sink: ExportSink,
): Promise<void> {
  const hubGrant = await ownGrant(trx, workspaceId, hubId, me.id)
  enforce(can(me, 'hub.export', { hubGrant }), 'Hub')
  const template = await readHubTemplate(trx, workspaceId, hubId, { viewBytesCap: false })
  const header: Extract<HubExportLine, { type: 'header' }> = {
    type: 'header',
    format: HUB_EXPORT_FORMAT,
    version: HUB_EXPORT_VERSION,
    workspaceId,
    hubId,
    seq: await workspaceSeq(trx, workspaceId),
    exportedAt: new Date().toISOString(),
    exportedBy: me.id,
  }
  sink.start(header)
  await sink.write(header)
  await sink.write({ type: 'template', template })

  const folderIds = [hubId, ...template.folders.map((f) => f.id)]
  const actorAttributes = new Set(
    (
      await trx
        .selectFrom('attribute')
        .select('id')
        .where('workspace_id', '=', workspaceId)
        .where('hub_id', '=', hubId)
        .where('type', '=', 'actor')
        .execute()
    ).map((a) => a.id),
  )
  // Only the hub's current actor attributes: an actor value under an attribute since deleted,
  // in an old revision's patch, is not named (its type is gone with it).
  const named = new Set<string>([me.id])
  const nameActors = (values: Record<string, unknown> | undefined) => {
    for (const [attributeId, value] of Object.entries(values ?? {})) {
      if (!actorAttributes.has(attributeId) || !Array.isArray(value)) continue
      for (const v of value) if (typeof v === 'string') named.add(v)
    }
  }
  const counts = { items: 0, links: 0, revisions: 0, comments: 0, principals: 0 }

  // Items, folder by folder, by number.
  for (const folderId of folderIds) {
    let after = 0
    for (;;) {
      const rows = await trx
        .selectFrom('item')
        .selectAll()
        .where('workspace_id', '=', workspaceId)
        .where('folder_id', '=', folderId)
        .where('seq_id', '>', after)
        .orderBy('seq_id')
        .limit(EXPORT_ITEM_PAGE)
        .execute()
      for (const row of rows) {
        const item = toItem(row)
        named.add(item.updatedBy)
        nameActors(item.values)
        counts.items++
        await sink.write({ type: 'item', item })
      }
      const last = rows.at(-1)
      if (!last || rows.length < EXPORT_ITEM_PAGE) break
      after = last.seq_id
    }
  }

  // Links, by source item, then attribute and target. Each page joins and sorts every link of
  // the page's IDs before its LIMIT: at most 200 IDs x 100 values per relation attribute today,
  // but quadratic in links per ID page, so revisit the page size if RELATION_MAX_VALUES rises. A target the caller can't read (in a hub
  // it has no grant on) is hidden from the join by row-level security: listed by ID only.
  for await (const ids of itemIdPages(trx, workspaceId, folderIds)) {
    let after: [number, string, string] = [0, '', '']
    for (;;) {
      const { rows } = await sql<{
        ord: number
        attribute_id: string
        from_item: string
        to_item: string
        target_hub: string | null
      }>`
        SELECT p.ord, l.from_item, l.attribute_id, l.to_item, t.hub_id AS target_hub
        FROM unnest(${ids}::text[]) WITH ORDINALITY AS p(id, ord)
        JOIN link l ON l.workspace_id = ${workspaceId} AND l.from_item = p.id
        LEFT JOIN item t ON t.workspace_id = l.workspace_id AND t.id = l.to_item
        WHERE (p.ord, l.attribute_id, l.to_item) > (${after[0]}, ${after[1]}, ${after[2]})
        ORDER BY p.ord, l.attribute_id, l.to_item
        LIMIT ${EXPORT_ROW_PAGE}
      `.execute(trx)
      for (const r of rows) {
        counts.links++
        await sink.write({
          type: 'link',
          attributeId: r.attribute_id,
          sourceId: r.from_item,
          targetId: r.to_item,
          targetHubId: r.target_hub,
        })
      }
      const last = rows.at(-1)
      if (!last || rows.length < EXPORT_ROW_PAGE) break
      after = [last.ord, last.attribute_id, last.to_item]
    }
  }

  // Revisions, by item, then version (which orders an item's revisions as `seq` does).
  for await (const ids of itemIdPages(trx, workspaceId, folderIds)) {
    let after: [number, number] = [0, 0]
    for (;;) {
      const { rows } = await sql<
        { ord: number; item_id: string } & Pick<
          Selectable<RevisionTable>,
          (typeof REVISION_ENTRY_COLUMNS)[number]
        >
      >`
        SELECT p.ord, r.item_id, r.seq, r.version, r.patch, r.actor, r.at, r.cause
        FROM unnest(${ids}::text[]) WITH ORDINALITY AS p(id, ord)
        JOIN revision r ON r.workspace_id = ${workspaceId} AND r.item_id = p.id
        WHERE r.hub_id = ${hubId} AND (p.ord, r.version) > (${after[0]}, ${after[1]})
        ORDER BY p.ord, r.version
        LIMIT ${EXPORT_ROW_PAGE}
      `.execute(trx)
      for (const r of rows) {
        const revision = toRevisionEntry(workspaceId, r.item_id, r)
        named.add(revision.actor)
        if (revision.patch && 'values' in revision.patch) nameActors(revision.patch.values)
        counts.revisions++
        await sink.write({ type: 'revision', itemId: r.item_id, revision })
      }
      const last = rows.at(-1)
      if (!last || rows.length < EXPORT_ROW_PAGE) break
      after = [last.ord, last.version]
    }
  }

  // Comments, by item, then `seq`, tombstones in place, with their reactions.
  for await (const ids of itemIdPages(trx, workspaceId, folderIds)) {
    let after: [number, number] = [0, 0]
    for (;;) {
      const { rows } = await sql<{ ord: number } & Selectable<CommentTable>>`
        SELECT p.ord, c.*
        FROM unnest(${ids}::text[]) WITH ORDINALITY AS p(id, ord)
        JOIN comment c ON c.workspace_id = ${workspaceId} AND c.item_id = p.id
        WHERE c.hub_id = ${hubId} AND (p.ord, c.seq) > (${after[0]}, ${after[1]})
        ORDER BY p.ord, c.seq
        LIMIT ${EXPORT_COMMENT_PAGE}
      `.execute(trx)
      const comments = await toComments(trx, workspaceId, rows)
      for (const name of namedIn(comments)) named.add(name)
      for (const comment of comments) {
        counts.comments++
        await sink.write({ type: 'comment', comment })
      }
      const last = rows.at(-1)
      if (!last || rows.length < EXPORT_COMMENT_PAGE) break
      after = [last.ord, last.seq]
    }
  }

  // The principals named above, by ID: at most `MAX_PRINCIPAL_REFS` per call.
  const ids = [...named].sort()
  for (let i = 0; i < ids.length; i += MAX_PRINCIPAL_REFS) {
    for (const principal of await principalRefs(trx, ids.slice(i, i + MAX_PRINCIPAL_REFS))) {
      counts.principals++
      await sink.write({ type: 'principal', principal })
    }
  }

  await sink.write({ type: 'end', counts })
}

/** The IDs of the hub's items in export order, `EXPORT_ITEM_PAGE` at a time. */
async function* itemIdPages(
  trx: Trx,
  workspaceId: string,
  folderIds: readonly string[],
): AsyncGenerator<string[]> {
  for (const folderId of folderIds) {
    let after = 0
    for (;;) {
      const rows = await trx
        .selectFrom('item')
        .select(['id', 'seq_id'])
        .where('workspace_id', '=', workspaceId)
        .where('folder_id', '=', folderId)
        .where('seq_id', '>', after)
        .orderBy('seq_id')
        .limit(EXPORT_ITEM_PAGE)
        .execute()
      if (rows.length > 0) yield rows.map((r) => r.id)
      const last = rows.at(-1)
      if (!last || rows.length < EXPORT_ITEM_PAGE) break
      after = last.seq_id
    }
  }
}

// ----------------------------------------------------------------------------------------
// Route

const hubParams = z.object({ workspaceId: idSchema, hubId: idSchema })

/** Thrown into the export when the client has gone or stopped reading. */
class ExportAborted extends Error {}

/** Registers `GET /hubs/:hubId/export` in the workspace scope. */
export function registerHubExportRoutes(
  ws: FastifyInstance,
  db: Kysely<Database>,
  stallMs: number = EXPORT_STALL_MS,
): void {
  ws.get('/hubs/:hubId/export', async (request, reply) => {
    const { workspaceId, hubId } = parse(hubParams, request.params)
    const body = new PassThrough()
    // Fastify listens too and ends the response; this keeps a cut stream from crashing the
    // process when no one else is listening any more (the client already gone).
    body.on('error', () => undefined)

    /** Resolves once `drain` or `close` fires, or rejects after `stallMs`. */
    const drained = () =>
      new Promise<void>((resolve, reject) => {
        const done = () => {
          clearTimeout(timer)
          body.off('drain', done)
          body.off('close', done)
          resolve()
        }
        const timer = setTimeout(() => {
          body.off('drain', done)
          body.off('close', done)
          reject(new ExportAborted('the client stopped reading the export'))
        }, stallMs)
        body.on('drain', done)
        body.on('close', done)
      })

    let sending = false
    let started: (header: { seq: number }) => void = () => undefined
    const ready = new Promise<{ seq: number }>((resolve) => {
      started = resolve
    })
    const sink: ExportSink = {
      start: (header) => {
        sending = true
        started(header)
      },
      write: async (line) => {
        if (body.destroyed) throw new ExportAborted('the client closed the export')
        // A close while waiting is caught by the next write.
        if (!body.write(`${JSON.stringify(line)}\n`)) await drained()
      },
    }

    const run = withScope(
      db,
      { workspaceId, principalId: request.principal.id },
      (trx) => writeHubExport(trx, workspaceId, request.principal, hubId, sink),
      { snapshot: true },
    )
    // Settles the stream either way. A refusal before `start` is answered below and the unsent
    // stream just closes; a failure after it can only cut the file short.
    run.then(
      () => body.end(),
      (error: unknown) => {
        if (!sending) {
          body.destroy()
          return
        }
        if (!(error instanceof ExportAborted)) request.log.error({ err: error }, 'export failed')
        body.destroy(error instanceof Error ? error : new Error(String(error)))
      },
    )
    // A refusal (403, 404, 422) rejects `run` before `start`: an ordinary error answer. `run`
    // can't resolve before `start`; if it ever did, that is a bug here, never a file to send.
    const { seq } = await Promise.race([
      ready,
      run.then((): never => {
        throw new Error('export ended before start')
      }),
    ])
    return reply
      .type(HUB_EXPORT_CONTENT_TYPE)
      .header('content-disposition', `attachment; filename="${hubId}-${String(seq)}.ndjson"`)
      .header('cache-control', 'no-store')
      .send(body)
  })
}
