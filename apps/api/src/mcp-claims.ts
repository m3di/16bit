import type { Filter } from '@16bit/core'
import type { CallToolResult } from '@modelcontextprotocol/server'

// The claim tools (D68, D91, #207): sugar over a D66 patch on two attributes the caller names,
// an actor ("Claimed by") and a date with a `freshFor` ("Claimed at"). Each call is one
// `PATCH /items/:itemId` with a condition, so the check and the write share one transaction and
// one clock reading after the row lock (D66): two agents racing for a claim can't both win.
// The schema has no lease and nothing expires a claim: `is_stale` on the date says it expired.
//
// The patch route needs the item's version (D8), which the tools don't take, so a claim reads the
// item first. The condition, not the version, decides who holds the claim: a 409 `conflict`
// means the item moved between the read and the write, and the patch is sent again at the
// version the 409 carries, so the condition is judged against the item as it is now.

export const MCP_CLAIM_TOOLS = ['claim_item', 'renew_claim', 'release_claim'] as const
export type ClaimTool = (typeof MCP_CLAIM_TOOLS)[number]

/** Patches sent after a 409 before the conflict is the answer. */
const CONFLICT_RETRIES = 3

type Args = Record<string, unknown>

/** One inner request, as `mcp.ts` runs it. */
export type RunInner = (inner: {
  method: 'GET' | 'PATCH'
  path: string
  body?: unknown
}) => Promise<CallToolResult>

/** The values a claim tool writes and the condition they are written under. */
export function claimPatch(
  tool: ClaimTool,
  actorAttributeId: string,
  atAttributeId: string,
  me: string,
): { values: Record<string, unknown>; condition: Filter } {
  const mine: Filter = { attribute: actorAttributeId, op: 'in', value: [me] }
  // Always true (an empty date is stale), but `is_stale` makes a date without `freshFor` a 400
  // for every claim tool, as the contract says, not only for `claim_item`.
  const hasFreshFor: Filter = {
    or: [
      { attribute: atAttributeId, op: 'is_stale' },
      { attribute: atAttributeId, op: 'is_not_empty' },
    ],
  }
  const now = { $now: 'PT0S' }
  switch (tool) {
    case 'claim_item':
      return {
        values: { [actorAttributeId]: [me], [atAttributeId]: now },
        condition: {
          or: [
            { attribute: actorAttributeId, op: 'is_empty' },
            { attribute: atAttributeId, op: 'is_stale' },
            mine,
          ],
        },
      }
    case 'renew_claim':
      return { values: { [atAttributeId]: now }, condition: { and: [mine, hasFreshFor] } }
    case 'release_claim':
      return {
        values: { [actorAttributeId]: null, [atAttributeId]: null },
        condition: { and: [mine, hasFreshFor] },
      }
  }
}

const versionOf = (body: unknown): number | undefined => {
  const v = (body as { version?: unknown } | undefined)?.version
  return typeof v === 'number' ? v : undefined
}

/** Runs one claim tool as the caller (`me`, its principal): a read, then the conditional patch. */
export async function runClaim(
  run: RunInner,
  tool: ClaimTool,
  args: Args,
  me: string,
): Promise<CallToolResult> {
  const path = `/items/${encodeURIComponent(String(args['itemId']))}`
  const read = await run({ method: 'GET', path })
  if (read.isError) return read
  let version = versionOf(read.structuredContent)
  const { values, condition } = claimPatch(
    tool,
    String(args['actorAttributeId']),
    String(args['atAttributeId']),
    me,
  )
  const body = {
    values,
    condition,
    ...(args['clientMutationId'] !== undefined && { clientMutationId: args['clientMutationId'] }),
    ...(args['cause'] !== undefined && { cause: args['cause'] }),
  }
  for (let attempt = 0; ; attempt++) {
    const result = await run({ method: 'PATCH', path, body: { ...body, version } })
    const structured = result.structuredContent as
      { error?: unknown; current?: unknown } | undefined
    const moved = result.isError && structured?.error === 'conflict'
    if (!moved || attempt >= CONFLICT_RETRIES) return result
    version = versionOf(structured.current)
    if (version === undefined) return result
  }
}
