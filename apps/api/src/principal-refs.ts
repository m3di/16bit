import { MAX_PRINCIPAL_REFS, type Item, type PrincipalRef } from '@16bit/core'
import { sql, type Transaction } from 'kysely'
import type { Database } from './db/database.ts'

// Names for the principals a response names (D106): comment authors, deleters, mentioned
// principals and reactors, and the single-item read's actor values and `updatedBy`. Agents can't
// read `principal` beyond themselves, so the names come from `principal_refs()` (0020), which
// answers for any principal ID of the caller's workspace. Pass it only IDs taken from the entries
// the response returns, read under the caller's row-level security.

type Trx = Transaction<Database>

/**
 * `{ id, name, kind }` for each of `ids` that is a principal of the workspace, removed members
 * included, each once, by ID. At most `MAX_PRINCIPAL_REFS`: past that, the IDs that sort last are
 * left out, which no page of entries comes near.
 */
export async function principalRefs(trx: Trx, ids: Iterable<string>): Promise<PrincipalRef[]> {
  const unique = [...new Set(ids)].sort().slice(0, MAX_PRINCIPAL_REFS)
  if (unique.length === 0) return []
  const { rows } = await sql<PrincipalRef>`
    SELECT id, name, kind FROM principal_refs(${unique}::text[])
  `.execute(trx)
  return rows
}

/**
 * The principals the single-item read names (D106): the item's `updatedBy` and every ID in its
 * actor values. Run in the reader's scope, after the item's hub was checked.
 */
export async function itemPrincipals(
  trx: Trx,
  workspaceId: string,
  item: Item,
): Promise<PrincipalRef[]> {
  const ids = [item.updatedBy]
  const attributeIds = Object.keys(item.values)
  if (attributeIds.length > 0) {
    const actors = await trx
      .selectFrom('attribute')
      .select('id')
      .where('workspace_id', '=', workspaceId)
      .where('hub_id', '=', item.hubId)
      .where('type', '=', 'actor')
      .where('id', 'in', attributeIds)
      .execute()
    for (const { id } of actors) {
      const value = item.values[id]
      if (Array.isArray(value)) ids.push(...value.filter((v): v is string => typeof v === 'string'))
    }
  }
  return principalRefs(trx, ids)
}
