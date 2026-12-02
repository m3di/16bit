import { itemWriteResultSchema, type Item } from '@16bit/core'

// Tests only. Item reads and writes carry the workspace `seq` (D58, #170), and the single-item
// read names its principals (D106); tests that compare items take both off, as the web store
// does (`withoutSeq`).

/**
 * A plain item response (a write, or a read without `expand`), checked, without its `seq` and,
 * on a read, its `principals`.
 */
export function itemOf(body: unknown): Item {
  const rest = { ...(body as Record<string, unknown>) }
  delete rest['principals']
  const item: Item & { seq?: number } = itemWriteResultSchema.parse(rest)
  delete item.seq
  return item
}
