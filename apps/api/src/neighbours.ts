import {
  MAX_HIDDEN_NEIGHBOURS,
  MAX_NEIGHBOUR_EDGES,
  type NeighbourDirection,
  type NeighbourNode,
  type Neighbours,
  type Subject,
} from '@16bit/core'
import { sql, type RawBuilder, type Transaction } from 'kysely'
import { checkHub } from './access.ts'
import type { Database } from './db/database.ts'
import { workspaceSeq } from './db/scope.ts'
import { HttpError } from './http.ts'
import { getItem } from './items.ts'
import { toItem } from './mappers.ts'

// Neighbours (D67, #206): `GET /items/:itemId/neighbours`. An item's local graph over `link`,
// read as the caller under row-level security in one snapshot, at most two links deep.
//
// - Each ring (depth 1, then depth 2) is one statement: the distinct items linked from or to
//   the ring before it, through the followed attributes, that the caller can read (`item`'s
//   policy hides the rest), not already listed, by ID, `LIMIT` the room left plus one. The node
//   cap is that `LIMIT`; the row past it only says `truncated`.
// - Depth 2 walks from every depth-1 item, so it runs only when depth 1 wasn't cut: with depth
//   1 cut there is no room left for depth 2 anyway.
// - `edges`: every link between two listed items through the followed attributes, whichever
//   way it points (each is an `out` link of one listed item and an `in` link of the other), by
//   `from`, `attributeId`, `to`, `LIMIT` the edge cap plus one.
// - `hidden`: `hidden_neighbours` (migration 0019) counts the distinct items the walk reached
//   that the caller can't read, from the item and, at depth 2, the depth-1 items it walked
//   from; it returns a count only. Links into a readable item from a hidden one are invisible
//   under row-level security, so only a definer function can count them, as for backlinks.

export interface NeighboursQuery {
  depth: number
  direction: NeighbourDirection
  attributes?: string[] | undefined
  limit: number
}

export interface NeighbourCaps {
  maxEdges?: number | undefined
  maxHidden?: number | undefined
}

type Row = Parameters<typeof toItem>[0]

/**
 * The statement for one ring: readable items linked from or to `frontier` through
 * `attributes` (all relations when null), not in `exclude`, by ID, at most `room + 1`.
 * Exported so tests can EXPLAIN it.
 */
export function ringStatement(
  workspaceId: string,
  frontier: string[],
  exclude: string[],
  direction: NeighbourDirection,
  attributes: string[] | null,
  room: number,
): RawBuilder<Row> {
  const followed = attributes ? sql`AND l.attribute_id = ANY (${attributes}::text[])` : sql``
  const out = sql`
    SELECT l.to_item AS id FROM link l
    WHERE l.workspace_id = ${workspaceId} AND l.from_item = ANY (${frontier}::text[]) ${followed}`
  const into = sql`
    SELECT l.from_item AS id FROM link l
    WHERE l.workspace_id = ${workspaceId} AND l.to_item = ANY (${frontier}::text[]) ${followed}`
  const reached = direction === 'out' ? out : direction === 'in' ? into : sql`${out} UNION ${into}`
  return sql<Row>`
    SELECT i.* FROM item i
    WHERE i.workspace_id = ${workspaceId}
      AND i.id IN (${reached})
      AND NOT (i.id = ANY (${exclude}::text[]))
    ORDER BY i.id
    LIMIT ${room + 1}
  `
}

/** Links between the listed items through `attributes`, by from, attribute, to. */
export function edgesStatement(
  workspaceId: string,
  ids: string[],
  attributes: string[] | null,
  maxEdges: number,
): RawBuilder<{ from: string; attributeId: string; to: string }> {
  const followed = attributes ? sql`AND l.attribute_id = ANY (${attributes}::text[])` : sql``
  return sql`
    SELECT l.from_item AS "from", l.attribute_id AS "attributeId", l.to_item AS "to"
    FROM link l
    WHERE l.workspace_id = ${workspaceId}
      AND l.from_item = ANY (${ids}::text[]) AND l.to_item = ANY (${ids}::text[]) ${followed}
    ORDER BY l.from_item, l.attribute_id, l.to_item
    LIMIT ${maxEdges + 1}
  `
}

/**
 * The neighbours of `itemId`, in the caller's snapshot scope. A missing or hidden item is 404,
 * before `attributes` is checked; an attribute that isn't a relation the caller can read is
 * 400, alike for missing and hidden ones.
 */
export async function readNeighbours(
  trx: Transaction<Database>,
  workspaceId: string,
  principal: Subject,
  itemId: string,
  query: NeighboursQuery,
  caps: NeighbourCaps = {},
): Promise<Neighbours> {
  const maxEdges = caps.maxEdges ?? MAX_NEIGHBOUR_EDGES
  const maxHidden = caps.maxHidden ?? MAX_HIDDEN_NEIGHBOURS
  const item = await getItem(trx, workspaceId, itemId)
  await checkHub(trx, workspaceId, principal, item.hubId, 'hub.read', 'Item')

  const attributes = query.attributes ?? null
  if (attributes) {
    // Row-level security shows only attributes of hubs the caller can read.
    const found = await trx
      .selectFrom('attribute')
      .select('id')
      .where('workspace_id', '=', workspaceId)
      .where('id', 'in', attributes)
      .where('type', '=', 'relation')
      .execute()
    const known = new Set(found.map((a) => a.id))
    const unknown = attributes.filter((id) => !known.has(id))
    if (unknown.length > 0) {
      throw new HttpError(
        'invalid_request',
        `attributes: not a relation attribute you can read: ${unknown.join(', ')}`,
        {
          errors: unknown.map((id) => ({
            path: `attributes.${String(attributes.indexOf(id))}`,
            message: `${id} is not a relation attribute you can read`,
          })),
        },
      )
    }
  }

  const ring = async (frontier: string[], exclude: string[], room: number) =>
    (
      await ringStatement(
        workspaceId,
        frontier,
        exclude,
        query.direction,
        attributes,
        room,
      ).execute(trx)
    ).rows

  const nodes: NeighbourNode[] = [{ depth: 0, item }]
  let truncated = false
  const first = await ring([itemId], [itemId], query.limit)
  if (first.length > query.limit) truncated = true
  const ring1 = first.slice(0, query.limit)
  for (const row of ring1) nodes.push({ depth: 1, item: toItem(row) })

  const ring1Ids = ring1.map((r) => r.id)
  // The items the walk went on from: depth 2 walks from every depth-1 item, or from none.
  const walked = [itemId]
  if (query.depth === 2 && !truncated && ring1Ids.length > 0) {
    walked.push(...ring1Ids)
    const room = query.limit - ring1Ids.length
    const second = await ring(ring1Ids, [itemId, ...ring1Ids], room)
    if (second.length > room) truncated = true
    for (const row of second.slice(0, room)) nodes.push({ depth: 2, item: toItem(row) })
  }

  const ids = nodes.map((n) => n.item.id)
  const { rows: edgeRows } = await edgesStatement(workspaceId, ids, attributes, maxEdges).execute(
    trx,
  )
  if (edgeRows.length > maxEdges) truncated = true
  const edges = edgeRows.slice(0, maxEdges)

  const out = query.direction !== 'in'
  const into = query.direction !== 'out'
  const { rows: hiddenRows } = await sql<{ n: number }>`
    SELECT hidden_neighbours(${walked}::text[], ${out}, ${into}, ${attributes}::text[], ${maxHidden})
      AS n
  `.execute(trx)
  const hidden = hiddenRows[0]?.n ?? 0

  return { nodes, edges, truncated, hidden, seq: await workspaceSeq(trx, workspaceId) }
}
