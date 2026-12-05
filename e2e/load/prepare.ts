// The load test's people and agents (M7-10, Q7), made once through the API before the runs, and
// printed as JSON on stdout for load.js. run.sh writes it to the gitignored .state/ and never
// to the log: it holds agent secrets and session cookies. CI only, inside the load stack's
// network (compose.yaml), where the API is http://proxy:8080. Node built-ins only.
//
// On the 2,000-task hub `pnpm seed:large --project` makes ("Parcel Tracker at scale"):
// - "Claimed by" and "Claimed at" (with freshFor), the two attributes the claim tools need (D91);
// - 15 editor agent keys, each owning a few backlog items no one else patches, so it can tell
//   afterwards that every write it was answered for is in the history;
// - a pool of items every agent claims from, so claims contend;
// - 50 people, each a workspace member through an invite, with viewer access to the hub and a
//   session of their own (the in-flight limit of D83 and the feed's socket cap count per
//   principal and per session). 50 acceptances and one sign-in stay under the 100 per address
//   that sign-in and invites share (D107).

const BASE = process.env['BASE_URL'] ?? 'http://proxy:8080'
const WS = 'large'
const HUB = 'scale'
const AGENTS = 15
const ITEMS_PER_AGENT = 2
const POOL = 10
const PEOPLE = 50
const OWNER = { email: 'owner@example.com', password: '16bit-dev-password' }

export const CLAIMED_BY = `${HUB}-claimed-by`
export const CLAIMED_AT = `${HUB}-claimed-at`

interface Answer {
  status: number
  body: unknown
  sid: string | null
}

async function call(
  method: string,
  path: string,
  options: { sid?: string; body?: unknown } = {},
): Promise<Answer> {
  const headers: Record<string, string> = {}
  if (options.sid !== undefined) headers['cookie'] = `sid=${options.sid}`
  if (options.body !== undefined) headers['content-type'] = 'application/json'
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    ...(options.body !== undefined && { body: JSON.stringify(options.body) }),
  })
  const text = await res.text()
  const sid =
    res.headers
      .getSetCookie()
      .map((c) => /^sid=([^;]+)/.exec(c)?.[1])
      .find((v) => v !== undefined) ?? null
  return { status: res.status, body: text === '' ? null : (JSON.parse(text) as unknown), sid }
}

/** The answer's body, or a thrown error naming the call; never the body of a sign-in. */
function expectStatus(answer: Answer, status: number, what: string): Record<string, unknown> {
  if (answer.status !== status) {
    const error = (answer.body as { error?: unknown; message?: unknown } | null) ?? {}
    throw new Error(
      `${what}: ${String(answer.status)} ${String(error.error)} ${String(error.message)}`,
    )
  }
  return answer.body as Record<string, unknown>
}

const login = await call('POST', '/v1/auth/login', { body: OWNER })
expectStatus(login, 200, 'owner sign-in')
const owner = login.sid
if (owner === null) throw new Error('owner sign-in: no session cookie')
const v1 = `/v1/workspaces/${WS}`

// The claim attributes, unless an earlier run of this script made them.
const hub = expectStatus(await call('GET', `${v1}/hubs/${HUB}`, { sid: owner }), 200, 'hub')
const attributes = (hub['attributes'] as { id: string }[]).map((a) => a.id)
if (!attributes.includes(CLAIMED_BY)) {
  const by = { id: CLAIMED_BY, name: 'Claimed by', type: 'actor', config: { multiple: false } }
  expectStatus(
    await call('POST', `${v1}/hubs/${HUB}/attributes`, { sid: owner, body: by }),
    201,
    'claimed by',
  )
}
if (!attributes.includes(CLAIMED_AT)) {
  const at = {
    id: CLAIMED_AT,
    name: 'Claimed at',
    type: 'date',
    config: { includeTime: true, freshFor: 'PT2H' },
  }
  expectStatus(
    await call('POST', `${v1}/hubs/${HUB}/attributes`, { sid: owner, body: at }),
    201,
    'claimed at',
  )
}

// Shown on the backlog, whose items the agents claim: a value needs its attribute on the folder.
const backlogId = `${HUB}-backlog`
const shown = (
  hub['folderAttributes'] as {
    folderId: string
    attributeId: string
    required: boolean
    position: number
  }[]
)
  .filter((fa) => fa.folderId === backlogId)
  .sort((a, b) => a.position - b.position)
const missing = [CLAIMED_BY, CLAIMED_AT].filter((id) => !shown.some((fa) => fa.attributeId === id))
if (missing.length > 0) {
  const backlog = (hub['folders'] as { id: string; version: number }[]).find(
    (f) => f.id === backlogId,
  )
  if (backlog === undefined) throw new Error('backlog: no such folder')
  expectStatus(
    await call('PUT', `${v1}/folders/${backlogId}/attributes`, {
      sid: owner,
      body: {
        version: backlog.version,
        attributes: [
          ...shown.map((fa) => ({ attributeId: fa.attributeId, required: fa.required })),
          ...missing.map((attributeId) => ({ attributeId, required: false })),
        ],
      },
    }),
    200,
    'backlog attributes',
  )
}

// A folder of its own for the one-shot items agents create (load.js), so the backlog, and with
// it the views and their budgets, stays at the seeded 2,000 tasks.
const ONE_SHOT_FOLDER = `${HUB}-load-one-shot`
if (!(hub['folders'] as { id: string }[]).some((f) => f.id === ONE_SHOT_FOLDER)) {
  const folder = expectStatus(
    await call('POST', `${v1}/hubs/${HUB}/folders`, {
      sid: owner,
      body: { id: ONE_SHOT_FOLDER, parentId: HUB, name: 'Load one-shot', color: 'slate' },
    }),
    201,
    'one-shot folder',
  )
  expectStatus(
    await call('PUT', `${v1}/folders/${ONE_SHOT_FOLDER}/attributes`, {
      sid: owner,
      body: {
        version: folder['version'] as number,
        attributes: [{ attributeId: `${HUB}-title` }, { attributeId: `${HUB}-rank` }],
      },
    }),
    200,
    'one-shot folder attributes',
  )
}

const page = expectStatus(
  await call('POST', `${v1}/query`, {
    sid: owner,
    body: { from: `${HUB}-backlog`, limit: AGENTS * ITEMS_PER_AGENT + POOL, order: 'number' },
  }),
  200,
  'backlog',
)
const ids = (page['items'] as { id: string }[]).map((i) => i.id)
if (ids.length < AGENTS * ITEMS_PER_AGENT + POOL) {
  throw new Error(`backlog: ${String(ids.length)} items; run seed:large --project first`)
}

const agents = []
for (let i = 0; i < AGENTS; i++) {
  const created = expectStatus(
    await call('POST', `${v1}/hubs/${HUB}/agent-keys`, {
      sid: owner,
      body: { name: `load-agent-${String(i + 1)}`, hubRole: 'editor' },
    }),
    201,
    'agent key',
  )
  agents.push({
    principalId: (created['key'] as { id: string }).id,
    secret: created['secret'] as string,
    items: ids.slice(i * ITEMS_PER_AGENT, (i + 1) * ITEMS_PER_AGENT),
  })
}

const run = crypto.randomUUID().slice(0, 8)
const people = []
for (let i = 0; i < PEOPLE; i++) {
  const invite = expectStatus(
    await call('POST', `${v1}/invites`, { sid: owner, body: { workspaceRole: 'member' } }),
    201,
    'invite',
  )
  const accepted = await call('POST', `/v1/auth/invites/${invite['token'] as string}`, {
    body: {
      name: `Load reader ${String(i + 1)}`,
      email: `load-${run}-${String(i + 1)}@example.com`,
      password: crypto.randomUUID(),
    },
  })
  const member = expectStatus(accepted, 201, 'accept invite')
  if (accepted.sid === null) throw new Error('accept invite: no session cookie')
  const principalId = member['principalId'] as string
  expectStatus(
    await call('PUT', `${v1}/hubs/${HUB}/grants/${principalId}`, {
      sid: owner,
      body: { hubRole: 'viewer' },
    }),
    200,
    'grant',
  )
  people.push({ principalId, sid: accepted.sid })
}

process.stdout.write(
  JSON.stringify({
    workspaceId: WS,
    hubId: HUB,
    attributes: { claimedBy: CLAIMED_BY, claimedAt: CLAIMED_AT },
    agents,
    pool: ids.slice(AGENTS * ITEMS_PER_AGENT),
    oneShotFolder: ONE_SHOT_FOLDER,
    people,
  }),
)
