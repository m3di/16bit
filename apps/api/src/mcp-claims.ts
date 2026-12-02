import type { Attribute, Filter, HubDescription } from '@16bit/core'
import type { CallToolResult } from '@modelcontextprotocol/server'

// The claim tools (D68, D91, #207): sugar over a D66 patch on two attributes the caller names,
// an actor ("Claimed by") and a date with a `freshFor` ("Claimed at"). Each call is one
// `PATCH /items/:itemId` with a condition, so the check and the write share one transaction and
// one clock reading after the row lock (D66): two agents racing for a claim can't both win.
// The schema has no lease and nothing expires a claim: `is_stale` on the date says it expired.
//
// First the hub's attributes are read once, through `describe_hub`'s route, to check the two the
// caller names (D91): "Claimed by" a single actor, "Claimed at" a date with time and `freshFor`.
// Anything else is 400 `invalid_request`: a calendar date would be stale from its UTC midnight,
// so a claim could be taken again at once, and on a multi-valued actor `in` would match one
// holder among several and a claim or release would overwrite the others.
//
// The patch route needs the item's version (D8), which the tools don't take, so a claim reads the
// item next. The condition, not the version, decides who holds the claim: a 409 `conflict`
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
      return { values: { [atAttributeId]: now }, condition: mine }
    case 'release_claim':
      return {
        values: { [actorAttributeId]: null, [atAttributeId]: null },
        condition: mine,
      }
  }
}

/**
 * Why the two attributes can't hold a claim, or null when they can (D91). `truncated` is the hub
 * description's `truncated.attributes`: when the list was cut at the server's cap, an attribute
 * missing from it may still exist, so the message says the list was cut, not "no attribute".
 */
export function claimAttributesProblem(
  attributes: readonly Attribute[],
  actorAttributeId: string,
  atAttributeId: string,
  truncated = false,
): string | null {
  const by = attributes.find((x) => x.id === actorAttributeId)
  const at = attributes.find((x) => x.id === atAttributeId)
  if (actorAttributeId === atAttributeId) {
    return 'actorAttributeId and atAttributeId must be two different attributes'
  }
  const missing = (arg: string, id: string) =>
    truncated
      ? `${arg}: "${id}" is not among the first ${String(attributes.length)} attributes of this hub; ` +
        'the hub description was cut there, so the claim tools cannot check it'
      : `${arg}: no attribute "${id}" in this hub`
  if (!by) return missing('actorAttributeId', actorAttributeId)
  if (!at) return missing('atAttributeId', atAttributeId)
  if (by.type !== 'actor')
    return `actorAttributeId: "${by.id}" is a ${by.type} attribute, not an actor`
  if (by.config.multiple)
    return `actorAttributeId: "${by.id}" holds several actors; a claim needs one`
  if (at.type !== 'date') return `atAttributeId: "${at.id}" is a ${at.type} attribute, not a date`
  if (!at.config.includeTime) return `atAttributeId: "${at.id}" is a date without time`
  if (at.config.freshFor === undefined) return `atAttributeId: "${at.id}" has no freshFor`
  return null
}

/** A 400 `invalid_request` as the API answers it. */
function invalidRequest(message: string): CallToolResult {
  const body = { error: 'invalid_request', message }
  return {
    content: [{ type: 'text', text: JSON.stringify(body) }],
    structuredContent: body,
    isError: true,
    _meta: { httpStatus: 400 },
  }
}

const versionOf = (body: unknown): number | undefined => {
  const v = (body as { version?: unknown } | undefined)?.version
  return typeof v === 'number' ? v : undefined
}

/**
 * Runs one claim tool as the caller (`me`, its principal, in the key's hub `hubId`): the hub's
 * attributes, the item, then the conditional patch.
 */
export async function runClaim(
  run: RunInner,
  tool: ClaimTool,
  args: Args,
  me: string,
  hubId: string,
): Promise<CallToolResult> {
  const actorAttributeId = String(args['actorAttributeId'])
  const atAttributeId = String(args['atAttributeId'])
  const hub = await run({ method: 'GET', path: `/hubs/${encodeURIComponent(hubId)}` })
  if (hub.isError) return hub
  const description = hub.structuredContent as HubDescription | undefined
  const problem = claimAttributesProblem(
    description?.attributes ?? [],
    actorAttributeId,
    atAttributeId,
    description?.truncated.attributes ?? false,
  )
  if (problem !== null) return invalidRequest(problem)

  const path = `/items/${encodeURIComponent(String(args['itemId']))}`
  const read = await run({ method: 'GET', path })
  if (read.isError) return read
  let version = versionOf(read.structuredContent)
  const { values, condition } = claimPatch(tool, actorAttributeId, atAttributeId, me)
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
