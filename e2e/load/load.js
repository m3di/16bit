// The load test (M7-10, Q7), for k6 2.4.0. CI only, through run.sh: never on a laptop.
//
// The load, on the 2,000-task hub of `pnpm seed:large --project`, with the people and agents
// prepare.ts made:
// - 15 agents, each with its own editor key, in a cycle every AGENT_CYCLE_MS: create an item
//   no one writes again (a one-shot change; in a folder of its own, so the backlog stays at
//   2,000 tasks) and send the create again with the same clientMutationId, as a client whose
//   answer was lost would; read one of its items and patch it over HTTP, patch its other item
//   with the `patch_item` MCP tool, then `claim_item` an item of a shared pool and
//   `release_claim` it when the claim was won. A contended claim (412) is an answer, not an
//   error. A write that got no answer (the instance died, the proxy said 502) is sent again
//   with the same clientMutationId (D59), so it lands once whichever instance takes it.
// - 50 people, each signed in with a session of their own, holding a feed socket on the hub
//   and reading the Home and My work views (view data) every READ_EVERY_MS, one read at a time.
//
// Pass (Q7):
// - p95 within the existing budgets (BUDGETS below), and no errors;
// - every feed client sees every change, whichever instance it is connected to: once the
//   writes stop, each person compares the latest version of every item it got on its socket
//   with GET /changes over the same range, and counts any item it is behind on. Patched items
//   are written again and again, so a missed change there is soon covered; the one-shot items
//   are not, so a change missed at any point of the run still shows;
// - no acknowledged write is lost: each agent reads its items' history at the end and checks
//   that every write it was answered for is there, with the value it wrote;
// - with KILL=1, run.sh kills one instance mid-run: its sockets close, their clients reconnect
//   through the proxy and resume from their last `seq`, and the checks above still hold. Only
//   requests in flight on the dying instance may fail, at most one per VU
//   (MAX_TRANSPORT_FAILURES), and each is retried. One-shot creates made while a socket was down
//   must reach it in its resumed subscription's catch-up (feed_caught_up).
//
// The throughput is recorded, not gated (Q7): with SATURATION_SECONDS, 30 readers then read as
// fast as they are answered, after the load, and handleSummary reports the rate.

import { check, fail, sleep } from 'k6'
import exec from 'k6/execution'
import http from 'k6/http'
import { Counter } from 'k6/metrics'
import { clearTimeout, setTimeout } from 'k6/timers'
import { WebSocket } from 'k6/websockets'

const state = JSON.parse(open(__ENV.STATE_FILE || '/state/state.json'))
const BASE = __ENV.BASE_URL || 'http://proxy:8080'
const WS_BASE = BASE.replace(/^http/, 'ws')
const LABEL = __ENV.RUN_LABEL || 'run'
const INSTANCES = Number(__ENV.INSTANCES || 3)
const LOAD_SECONDS = Number(__ENV.LOAD_SECONDS || 120)
/** After the writes stop, before the people compare what their sockets got. */
const SETTLE_SECONDS = Number(__ENV.SETTLE_SECONDS || 15)
const SATURATION_SECONDS = Number(__ENV.SATURATION_SECONDS || 0)
const AGENT_CYCLE_MS = Number(__ENV.AGENT_CYCLE_MS || 6000)
const READ_EVERY_MS = Number(__ENV.READ_EVERY_MS || 5000)
const KILL = __ENV.KILL === '1'
/** Budgets gate only where Q7 asks (3 instances); at one instance they are recorded. */
const GATE_BUDGETS = __ENV.GATE_BUDGETS !== '0'
const MAX_TRANSPORT_FAILURES = Number(__ENV.MAX_TRANSPORT_FAILURES || 0)
/**
 * How long a person waits before reconnecting a dropped socket. The app starts at 1 s and
 * doubles to 30 s; the kill run waits longer, so the writes made while it is down are enough
 * to show its resume catching up.
 */
const RECONNECT_MS = Number(__ENV.RECONNECT_MS || 1000)

const WS = state.workspaceId
const HUB = state.hubId
const V1 = `${BASE}/v1/workspaces/${WS}`
const ATTR = {
  title: `${HUB}-title`,
  rank: `${HUB}-rank`,
  stage: `${HUB}-stage`,
  claimedBy: state.attributes.claimedBy,
  claimedAt: state.attributes.claimedAt,
}
const VIEWS = [`${HUB}-home`, `${HUB}-work`]
const STAGES = ['to-do', 'in-progress', 'in-review', 'in-qa']
/** The title prefix of the items agents create once and never write again. */
const ONE_SHOT = 'load one-shot'
const AGENTS = state.agents.length
const PEOPLE = state.people.length
const SATURATION_VUS = 30

/**
 * The existing budgets, as p95 of the server's answer (ms). View data: the project home on the
 * 2,000-task hub within 2 s with 15 agents writing (M4-12, project-home-budgets.spec.ts), of
 * which the view data read is the server's part. Single-item reads and writes, over HTTP or
 * MCP: a reader's 500 ms while a 100-operation batch writes (D75, batch-budget.test.ts).
 */
const BUDGETS = {
  'view-data': 2000,
  'get-item': 500,
  create: 500,
  patch: 500,
  'mcp-patch': 500,
  'mcp-claim': 500,
  'mcp-release': 500,
}

const unexpected = new Counter('unexpected_responses')
const transportFailures = new Counter('transport_failures')
const writesAcked = new Counter('writes_acked')
const lostWrites = new Counter('lost_writes')
const agentsVerified = new Counter('agents_verified')
const claimsWon = new Counter('claims_won')
const claimsContended = new Counter('claims_contended')
const feedChanges = new Counter('feed_changes')
const feedMissed = new Counter('feed_missed')
const feedErrors = new Counter('feed_errors')
const feedReconnects = new Counter('feed_reconnects')
const peopleChecked = new Counter('people_checked')
const saturationReads = new Counter('saturation_reads')
const oneShotCreated = new Counter('one_shot_created')
const oneShotChecked = new Counter('one_shot_checked')
const replaysMatched = new Counter('replays_matched')
const replayMismatches = new Counter('replay_mismatches')
const feedCaughtUp = new Counter('feed_caught_up')

const loadEnd = LOAD_SECONDS + SETTLE_SECONDS
const scenarios = {
  agents: {
    executor: 'per-vu-iterations',
    exec: 'agent',
    vus: AGENTS,
    iterations: 1,
    maxDuration: `${String(loadEnd + 60)}s`,
    tags: { phase: 'load' },
  },
  people: {
    executor: 'per-vu-iterations',
    exec: 'person',
    vus: PEOPLE,
    iterations: 1,
    maxDuration: `${String(loadEnd + 60)}s`,
    tags: { phase: 'load' },
  },
}
if (SATURATION_SECONDS > 0) {
  scenarios.saturation = {
    executor: 'constant-vus',
    exec: 'saturate',
    vus: SATURATION_VUS,
    duration: `${String(SATURATION_SECONDS)}s`,
    // After the people's check, which follows the settle.
    startTime: `${String(loadEnd + 20)}s`,
    tags: { phase: 'saturation' },
  }
}

const thresholds = {
  unexpected_responses: ['count==0'],
  transport_failures: [`count<=${String(MAX_TRANSPORT_FAILURES)}`],
  writes_acked: ['count>0'],
  lost_writes: ['count==0'],
  agents_verified: [`count==${String(AGENTS)}`],
  feed_missed: ['count==0'],
  feed_errors: ['count==0'],
  people_checked: [`count==${String(PEOPLE)}`],
  one_shot_created: ['count>0'],
  // At least one checked here; that every person checked every item created (and so that
  // GET /changes dropped none) is run.sh's check on the results, since a threshold reads one
  // metric only.
  one_shot_checked: ['count>0'],
  replays_matched: ['count>0'],
  replay_mismatches: ['count==0'],
  // Killed sockets must have come back; with no kill, none may drop.
  feed_reconnects: [KILL ? 'count>0' : 'count==0'],
  // With the kill: one-shot writes made while a socket was down reached it on its resume.
  feed_caught_up: [KILL ? 'count>0' : 'count>=0'],
}
for (const [name, ms] of Object.entries(BUDGETS)) {
  // Recorded either way: a threshold that always holds still puts the p95 in the summary.
  thresholds[`http_req_duration{phase:load,name:${name}}`] = [
    GATE_BUDGETS ? `p(95)<${String(ms)}` : 'p(95)>=0',
  ]
}

export const options = {
  scenarios,
  thresholds,
  summaryTrendStats: ['med', 'p(95)', 'p(99)', 'max'],
  setupTimeout: '30s',
}

// ----------------------------------------------------------------------------------------
// Shared

const TRANSPORT = new Set([0, 502, 503, 504])
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const jitter = (ms) => ms * (0.75 + Math.random() * 0.5)

/** Counts an answer that is neither expected nor a transport failure, and logs a few. */
let logged = 0
function surprise(name, res, detail = '') {
  unexpected.add(1, { name, status: String(res.status) })
  if (logged++ < 5) {
    console.error(`${LABEL}: ${name} answered ${String(res.status)} ${detail} ${res.body ?? ''}`)
  }
}

/** Sends `send()` until it gets an answer from an instance, up to 6 tries a second apart. */
function withRetry(name, send) {
  let res
  for (let attempt = 0; attempt < 6; attempt++) {
    res = send()
    if (!TRANSPORT.has(res.status)) return res
    transportFailures.add(1, { name })
    sleep(1)
  }
  return res
}

function agentParams(secret, name, extra = {}) {
  return {
    headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json', ...extra },
    tags: { name },
    responseType: 'text',
  }
}

function personParams(sid, name) {
  return { headers: { Cookie: `sid=${sid}` }, tags: { name }, responseType: 'text' }
}

// ----------------------------------------------------------------------------------------
// Setup

export function setup() {
  // A sample in each counter, so a threshold on one that never counted is judged on 0.
  for (const counter of [
    unexpected,
    transportFailures,
    writesAcked,
    lostWrites,
    agentsVerified,
    feedMissed,
    feedErrors,
    feedReconnects,
    peopleChecked,
    oneShotCreated,
    oneShotChecked,
    replaysMatched,
    replayMismatches,
    feedCaughtUp,
  ]) {
    counter.add(0)
  }
  const res = http.get(`${V1}/hubs/${HUB}`, personParams(state.people[0].sid, 'setup'))
  if (res.status !== 200) fail(`setup: the hub answered ${String(res.status)}`)
  return { t0: Date.now(), startSeq: res.json('seq') }
}

// ----------------------------------------------------------------------------------------
// Agents

let rpcId = 0

/** One MCP tool call; answers `{ res, status, body }`, status being the inner route's. */
function tool(secret, name, tag, args) {
  const payload = JSON.stringify({
    jsonrpc: '2.0',
    id: ++rpcId,
    method: 'tools/call',
    params: { name, arguments: args },
  })
  const res = withRetry(tag, () =>
    http.post(
      `${BASE}/mcp`,
      payload,
      agentParams(secret, tag, { Accept: 'application/json, text/event-stream' }),
    ),
  )
  if (res.status !== 200) return { res, status: res.status, body: null }
  // The answer is JSON, or one SSE `message` event holding it.
  const text = String(res.body)
  const data = text
    .split('\n')
    .filter((l) => l.startsWith('data:'))
    .map((l) => l.slice(5).trim())
    .join('')
  const rpc = JSON.parse(data || text)
  const result = rpc.result
  if (!result) return { res, status: -1, body: rpc.error ?? null }
  return { res, status: result._meta?.httpStatus ?? -1, body: result.structuredContent ?? null }
}

export function agent(data) {
  const index = exec.scenario.iterationInTest
  const me = state.agents[index]
  const end = data.t0 + LOAD_SECONDS * 1000
  const versions = {}
  const acked = []
  let n = 0

  const getItem = (id) => {
    const res = withRetry('get-item', () =>
      http.get(`${V1}/items/${id}`, agentParams(me.secret, 'get-item')),
    )
    if (res.status !== 200) {
      surprise('get-item', res)
      return null
    }
    return res.json()
  }
  const ack = (itemId, item, rank) => {
    writesAcked.add(1)
    acked.push({ itemId, version: item.version, rank })
    versions[itemId] = item.version
  }
  const values = (rank) => ({ [ATTR.rank]: rank, [ATTR.stage]: STAGES[n % STAGES.length] })
  const cause = (what) => ({ note: `[load] ${LABEL} agent ${String(index + 1)} ${what}` })

  // Their own items: no one else writes them, so the versions it is answered are the truth.
  for (const id of me.items) versions[id] = getItem(id)?.version ?? null

  while (Date.now() < end) {
    const started = Date.now()

    // 0. Create an item, in a folder of its own, that nothing writes again: a one-shot change.
    // A socket that misses it can't be covered by a later write to the same item, so it shows
    // at the end.
    // Then send the same create again, as a client whose answer was lost would (D59): it must
    // answer the same item, whichever instance takes it.
    {
      const rank = index * 1_000_000 + 500_000 + n
      const body = JSON.stringify({
        folderId: state.oneShotFolder,
        values: {
          [ATTR.title]: `${ONE_SHOT} ${LABEL} agent ${String(index + 1)} #${String(n)}`,
          [ATTR.rank]: rank,
        },
        clientMutationId: crypto.randomUUID(),
        cause: cause('one-shot create'),
      })
      const send = () =>
        withRetry('create', () => http.post(`${V1}/items`, body, agentParams(me.secret, 'create')))
      const res = send()
      if (res.status === 201) {
        const item = res.json()
        ack(item.id, item, rank)
        oneShotCreated.add(1)
        const again = send()
        if (again.status === 201 && again.json('id') === item.id) replaysMatched.add(1)
        else if (!TRANSPORT.has(again.status)) {
          replayMismatches.add(1)
          surprise('create', again, `(the replay of ${String(item.id)} answered another item)`)
        }
      } else if (!TRANSPORT.has(res.status)) {
        surprise('create', res)
      }
    }

    // 1. Read an item and patch it over HTTP.
    const a = me.items[n % me.items.length]
    const current = getItem(a)
    if (current) {
      const rank = index * 1_000_000 + n * 2
      const body = JSON.stringify({
        version: current.version,
        values: values(rank),
        clientMutationId: crypto.randomUUID(),
        cause: cause('http patch'),
      })
      const res = withRetry('patch', () =>
        http.patch(`${V1}/items/${a}`, body, agentParams(me.secret, 'patch')),
      )
      if (res.status === 200) ack(a, res.json(), rank)
      else if (TRANSPORT.has(res.status)) versions[a] = null
      else surprise('patch', res)
    }

    // 2. Patch its other item over MCP, at the version it was last answered.
    const b = me.items[(n + 1) % me.items.length]
    if (versions[b] === null) versions[b] = getItem(b)?.version ?? null
    if (versions[b] !== null) {
      const rank = index * 1_000_000 + n * 2 + 1
      const patched = tool(me.secret, 'patch_item', 'mcp-patch', {
        itemId: b,
        version: versions[b],
        values: values(rank),
        clientMutationId: crypto.randomUUID(),
        cause: cause('mcp patch'),
      })
      if (patched.status === 200) ack(b, patched.body, rank)
      else if (TRANSPORT.has(patched.status)) versions[b] = null
      else surprise('mcp-patch', patched.res, `(its route answered ${String(patched.status)})`)
    }

    // 3. Claim a pool item and release it; a claim another agent holds is a 412.
    const pooled = state.pool[Math.floor(Math.random() * state.pool.length)]
    const claim = {
      itemId: pooled,
      actorAttributeId: ATTR.claimedBy,
      atAttributeId: ATTR.claimedAt,
    }
    const claimed = tool(me.secret, 'claim_item', 'mcp-claim', {
      ...claim,
      clientMutationId: crypto.randomUUID(),
      cause: cause('claim'),
    })
    if (claimed.status === 200) {
      claimsWon.add(1)
      const released = tool(me.secret, 'release_claim', 'mcp-release', {
        ...claim,
        clientMutationId: crypto.randomUUID(),
        cause: cause('release'),
      })
      if (released.status !== 200 && !TRANSPORT.has(released.status)) {
        surprise('mcp-release', released.res, `(its route answered ${String(released.status)})`)
      }
    } else if (claimed.status === 412) {
      claimsContended.add(1)
    } else if (!TRANSPORT.has(claimed.status)) {
      surprise('mcp-claim', claimed.res, `(its route answered ${String(claimed.status)})`)
    }

    n++
    sleep(Math.max(0, jitter(AGENT_CYCLE_MS) - (Date.now() - started)) / 1000)
  }

  // Every write it was answered for is in its item's history, with the value it wrote: the
  // patches of its own items and each one-shot create.
  for (const id of new Set(acked.map((w) => w.itemId))) {
    const mine = acked.filter((w) => w.itemId === id)
    if (mine.length === 0) continue
    const lowest = Math.min(...mine.map((w) => w.version))
    const history = new Map()
    let cursor = null
    do {
      const url = `${V1}/items/${id}/revisions?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`
      const res = withRetry('revisions', () => http.get(url, agentParams(me.secret, 'revisions')))
      if (res.status !== 200) {
        surprise('revisions', res)
        break
      }
      const page = res.json()
      for (const entry of page.items) history.set(entry.version, entry)
      const oldest = page.items[page.items.length - 1]
      cursor = oldest && oldest.version > lowest ? page.nextCursor : null
    } while (cursor)
    for (const write of mine) {
      const entry = history.get(write.version)
      const rank = entry?.patch?.values?.[ATTR.rank]
      if (rank !== write.rank) {
        lostWrites.add(1)
        console.error(
          `${LABEL}: lost write ${id} v${String(write.version)}: wrote ${String(write.rank)}, history has ${String(rank)}`,
        )
      }
    }
  }
  agentsVerified.add(1)
}

// ----------------------------------------------------------------------------------------
// People

/** A view's tree version, which view data needs (D83). */
async function viewVersion(sid, folderId) {
  const res = await http.asyncRequest(
    'GET',
    `${V1}/folders/${folderId}/view`,
    null,
    personParams(sid, 'view'),
  )
  if (res.status !== 200) {
    surprise('view', res)
    return 0
  }
  return res.json('version')
}

/** Reads a view's data; a 409 `stale` moves to the version it answers. */
async function readView(sid, folderId, versions, name = 'view-data') {
  let res
  for (let attempt = 0; attempt < 6; attempt++) {
    res = await http.asyncRequest(
      'GET',
      `${V1}/folders/${folderId}/view/data?version=${String(versions[folderId])}&tz=UTC`,
      null,
      personParams(sid, name),
    )
    if (res.status === 409) {
      versions[folderId] = res.json('version')
      continue
    }
    // D83's in-flight limit, which the app retries silently. Only saturation readers that
    // share a person can meet it.
    if (res.status === 429) {
      await delay(200)
      continue
    }
    if (!TRANSPORT.has(res.status)) break
    transportFailures.add(1, { name })
    await delay(1000)
  }
  if (res.status !== 200) {
    if (!TRANSPORT.has(res.status)) surprise(name, res)
    return
  }
  const blocks = Object.entries(res.json('blocks'))
  const broken = blocks.filter(([, b]) => b.status === 'error' || b.status === 'invalid')
  if (broken.length > 0) surprise(name, res, `blocks ${broken.map(([id]) => id).join(', ')}`)
  check(res, { 'view data answered': () => broken.length === 0 })
}

/**
 * The latest version of every item of the hub changed after `after`, from GET /changes, and
 * whether it is a one-shot item.
 */
async function changedSince(sid, after) {
  const latest = new Map()
  let seq = after
  for (;;) {
    const res = await http.asyncRequest(
      'GET',
      `${V1}/changes?after=${String(seq)}&limit=1000`,
      null,
      personParams(sid, 'changes'),
    )
    if (res.status !== 200) {
      surprise('changes', res)
      return null
    }
    const page = res.json()
    for (const c of page.changes) {
      if (c.hubId !== HUB || !c.item) continue
      const oneShot = String(c.item.values[ATTR.title] ?? '').startsWith(ONE_SHOT)
      latest.set(c.itemId, { version: c.item.version, oneShot })
    }
    seq = page.seq
    if (!page.more) return latest
  }
}

export async function person(data) {
  const me = state.people[exec.scenario.iterationInTest]
  const writesEnd = data.t0 + LOAD_SECONDS * 1000
  const settled = data.t0 + (LOAD_SECONDS + SETTLE_SECONDS) * 1000
  const seen = new Map()
  let after = data.startSeq
  let done = false
  let socket = null
  let retry = null
  /** Set on a reconnect until the resumed subscription's first answer, its catch-up. */
  let resuming = false

  const connect = () => {
    if (done) return
    const ws = new WebSocket(`${WS_BASE}/v1/workspaces/${WS}/feed`, null, {
      // The cookie upgrade's Origin must name this host (D57).
      headers: { Cookie: `sid=${me.sid}`, Origin: BASE },
      tags: { name: 'feed' },
    })
    let gone = false
    const again = () => {
      if (gone || done) return
      gone = true
      feedReconnects.add(1)
      // As the app does: back off a little, with jitter, then resume from the last `seq`.
      resuming = true
      retry = setTimeout(connect, jitter(RECONNECT_MS))
    }
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'subscribe', hubId: HUB, after }))
    }
    ws.onmessage = (event) => {
      const msg = JSON.parse(String(event.data))
      if (msg.type === 'changes') {
        for (const c of msg.changes) {
          feedChanges.add(1)
          if (c.hubId !== HUB || !c.item) continue
          if ((seen.get(c.itemId) ?? 0) < c.item.version) seen.set(c.itemId, c.item.version)
          // One-shot writes made while this socket was down, delivered by the resume.
          if (resuming && String(c.item.values[ATTR.title] ?? '').startsWith(ONE_SHOT)) {
            feedCaughtUp.add(1)
          }
        }
        if (msg.hubIds.includes(HUB)) {
          after = msg.seq
          resuming = false
        }
      } else if (msg.type !== 'hub') {
        // `resync`, `access_lost` or `error`: none should happen here.
        feedErrors.add(1, { type: String(msg.type) })
        console.error(`${LABEL}: feed ${String(event.data)}`)
      }
    }
    ws.onerror = again
    ws.onclose = again
    socket = ws
  }
  connect()

  const versions = {}
  for (const folderId of VIEWS) versions[folderId] = await viewVersion(me.sid, folderId)
  let n = 0
  while (Date.now() < writesEnd) {
    await readView(me.sid, VIEWS[n++ % VIEWS.length], versions)
    await delay(jitter(READ_EVERY_MS))
  }
  await delay(Math.max(0, settled - Date.now()))

  // Every change of the run is on this socket by now, whichever instance holds it.
  const expected = await changedSince(me.sid, data.startSeq)
  done = true
  if (retry !== null) clearTimeout(retry)
  if (socket !== null) socket.close()
  if (expected === null) return
  let behind = 0
  let oneShots = 0
  for (const [itemId, { version, oneShot }] of expected) {
    if ((seen.get(itemId) ?? 0) < version) behind++
    if (oneShot) oneShots++
  }
  oneShotChecked.add(oneShots)
  if (behind > 0) {
    feedMissed.add(behind)
    console.error(
      `${LABEL}: a feed client is behind on ${String(behind)} of ${String(expected.size)} items`,
    )
  }
  peopleChecked.add(1)
}

// ----------------------------------------------------------------------------------------
// Saturation: readers with no pause, for the throughput (recorded, not gated).

const saturationVersions = {}

export async function saturate() {
  const me = state.people[(exec.vu.idInTest - 1) % PEOPLE]
  for (const folderId of VIEWS) {
    saturationVersions[folderId] ??= await viewVersion(me.sid, folderId)
  }
  const folderId = VIEWS[exec.vu.iterationInScenario % VIEWS.length]
  await readView(me.sid, folderId, saturationVersions, 'saturation-view-data')
  saturationReads.add(1)
}

// ----------------------------------------------------------------------------------------
// Summary: a JSON file per run for run.sh's job summary, and a few lines on stdout.

export function handleSummary(data) {
  const m = (name) => data.metrics[name]?.values ?? {}
  const count = (name) => m(name).count ?? 0
  const p95 = {}
  for (const name of Object.keys(BUDGETS)) {
    p95[name] = m(`http_req_duration{phase:load,name:${name}}`)['p(95)'] ?? null
  }
  const failed = Object.entries(data.metrics)
    .filter(([, metric]) => Object.values(metric.thresholds ?? {}).some((t) => !t.ok))
    .map(([name]) => name)
  const summary = {
    label: LABEL,
    instances: INSTANCES,
    kill: KILL,
    budgetsGated: GATE_BUDGETS,
    loadSeconds: LOAD_SECONDS,
    agents: AGENTS,
    people: PEOPLE,
    requests: count('http_reqs'),
    writesAcked: count('writes_acked'),
    writesPerSecond: count('writes_acked') / LOAD_SECONDS,
    claimsWon: count('claims_won'),
    claimsContended: count('claims_contended'),
    feedChanges: count('feed_changes'),
    feedReconnects: count('feed_reconnects'),
    feedMissed: count('feed_missed'),
    oneShotCreated: count('one_shot_created'),
    // Each person checks every one-shot item of the run, so this is the count per person.
    oneShotCheckedPerPerson: count('one_shot_checked') / PEOPLE,
    feedCaughtUp: count('feed_caught_up'),
    replaysMatched: count('replays_matched'),
    lostWrites: count('lost_writes'),
    unexpected: count('unexpected_responses'),
    transportFailures: count('transport_failures'),
    budgets: BUDGETS,
    p95,
    saturation:
      SATURATION_SECONDS > 0
        ? {
            seconds: SATURATION_SECONDS,
            readers: SATURATION_VUS,
            reads: count('saturation_reads'),
            readsPerSecond: count('saturation_reads') / SATURATION_SECONDS,
          }
        : null,
    thresholdsFailed: failed,
  }
  const lines = [
    `${LABEL}: ${String(INSTANCES)} instance(s)${KILL ? ', one killed mid-run' : ''}`,
    `  writes acked ${String(summary.writesAcked)}, lost ${String(summary.lostWrites)}`,
    `  feed changes ${String(summary.feedChanges)}, missed ${String(summary.feedMissed)}, reconnects ${String(summary.feedReconnects)}`,
    `  one-shot items created ${String(summary.oneShotCreated)}, checked per person ${String(summary.oneShotCheckedPerPerson)}, delivered on a resume ${String(summary.feedCaughtUp)}`,
    `  create replays answered the same item ${String(summary.replaysMatched)}`,
    `  unexpected ${String(summary.unexpected)}, transport failures ${String(summary.transportFailures)}`,
    ...Object.entries(p95).map(
      ([name, v]) =>
        `  p95 ${name}: ${v === null ? 'n/a' : v.toFixed(0)} ms (budget ${String(BUDGETS[name])})`,
    ),
    summary.saturation
      ? `  saturation: ${summary.saturation.readsPerSecond.toFixed(1)} view reads/s`
      : '',
    failed.length > 0 ? `  FAILED: ${failed.join(', ')}` : '  every threshold held',
    '',
  ]
  return {
    stdout: lines.filter((l) => l !== '').join('\n') + '\n',
    [`/results/${LABEL}.json`]: JSON.stringify(summary, null, 2),
  }
}
