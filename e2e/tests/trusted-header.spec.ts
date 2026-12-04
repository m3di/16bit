import { acceptedInviteSchema, createdInviteSchema, meSchema } from '@16bit/core'
import { spawn, type ChildProcess } from 'node:child_process'
import http from 'node:http'
import net from 'node:net'
import { fileURLToPath } from 'node:url'
import { createItem, gapHub, patchItem } from './support/gap-hub.ts'
import {
  expect,
  expectStatus,
  hubPath,
  itemsTable,
  test,
  WS,
  type Client,
} from './support/roles.ts'

// M7-09 (BLD-67): sign-in behind a login gateway (D72, #213), against a real API process with
// the feature on, as an operator runs it. The suite's own API has it off, so each worker starts
// a second one here on a free port, with `TRUSTED_HEADER` set and `TRUSTED_PROXIES` naming only
// 127.0.0.2. Requests "from the gateway" leave from that address; every other request comes from
// 127.0.0.1, an untrusted peer. Linux routes all of 127.0.0.0/8 to loopback, so this needs no
// network setup in CI (Playwright runs in CI only; macOS has 127.0.0.1 alone).
//
// The browser test puts a small gateway in front: `/v1` goes to that API with the login header
// added (and any copy from the browser dropped), the rest to the web dev server. A person
// opens the app through it with no cookie and no sign-in, and sees a change live over the feed.

const HEADER = 'x-e2e-login'
const GATEWAY_PEER = '127.0.0.2'
/** The Host `/mcp` answers on the second API; any name works, since only the header is compared. */
const MCP_HOST = 'mcp.e2e.test:1'
const API_ENTRY = fileURLToPath(new URL('../../apps/api/src/server.ts', import.meta.url))

interface TrustedApi {
  port: number
}

interface Answer {
  status: number
  body: string
}

/** One request to the second API, from `from` (the gateway's address or any other). */
function send(
  api: TrustedApi,
  input: {
    method?: string
    path: string
    from?: string
    headers?: Record<string, string>
    body?: unknown
  },
): Promise<Answer> {
  const body = input.body === undefined ? undefined : JSON.stringify(input.body)
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: api.port,
        method: input.method ?? 'GET',
        path: input.path,
        localAddress: input.from ?? '127.0.0.1',
        headers: {
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...input.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => {
          chunks.push(c)
        })
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') })
        })
        res.on('error', reject)
      },
    )
    req.on('error', reject)
    req.end(body)
  })
}

function expectAnswer(answer: Answer, status: number): void {
  expect(answer.status, answer.body).toBe(status)
}

/** Starts the API with the gateway settings and resolves with its port once it listens. */
async function startTrustedApi(): Promise<{ api: TrustedApi; child: ChildProcess }> {
  const child = spawn(process.execPath, [API_ENTRY], {
    cwd: fileURLToPath(new URL('../../apps/api/', import.meta.url)),
    env: {
      ...process.env,
      PORT: '0',
      HOST: '127.0.0.1',
      TRUSTED_HEADER: HEADER,
      TRUSTED_PROXIES: GATEWAY_PEER,
      TRUSTED_EMAIL_HEADER: '',
      MCP_ALLOWED_HOSTS: MCP_HOST,
      // The API never holds the owner's URL, and serves no web app here.
      MIGRATION_DATABASE_URL: '',
      WEB_ROOT: '',
      SIGN_IN_LIMIT_PER_IP: '10000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`The gateway API did not start in 60 s:\n${output}`))
    }, 60_000)
    const read = (chunk: Buffer) => {
      output += chunk.toString('utf8')
      const match = /api listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(output)
      if (match) {
        clearTimeout(timer)
        resolve(Number(match[1]))
      }
    }
    child.stdout.on('data', read)
    child.stderr.on('data', read)
    child.on('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`The gateway API exited with ${String(code)}:\n${output}`))
    })
  })
  return { api: { port }, child }
}

/**
 * A login gateway for the browser: `/v1` (requests and the feed's upgrade) to the second API
 * from the gateway's address with the login header set, everything else to the web dev server.
 */
async function startGateway(api: TrustedApi, web: URL, login: string) {
  const toApi = (url: string | undefined) => url === '/v1' || (url ?? '').startsWith('/v1/')
  const server = http.createServer((req, res) => {
    const api_ = toApi(req.url)
    // A gateway drops whatever copy of the header the client sent.
    const headers = Object.fromEntries(
      Object.entries(req.headers).filter(([name]) => name !== HEADER),
    )
    if (api_) headers[HEADER] = login
    else headers['host'] = web.host
    const upstream = http.request(
      {
        host: api_ ? '127.0.0.1' : web.hostname,
        port: api_ ? api.port : Number(web.port),
        method: req.method,
        path: req.url,
        headers,
        ...(api_ ? { localAddress: GATEWAY_PEER } : {}),
      },
      (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers)
        up.pipe(res)
      },
    )
    upstream.on('error', () => res.destroy())
    req.pipe(upstream)
  })
  // Upgraded sockets are no longer the server's connections, so close() would wait for them.
  const upgraded = new Set<net.Socket>()
  // Only the feed is forwarded; the dev server's own socket falls back to its direct address.
  server.on('upgrade', (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
    upgraded.add(socket)
    socket.on('close', () => upgraded.delete(socket))
    if (!toApi(req.url)) {
      socket.destroy()
      return
    }
    const lines = [`${req.method ?? 'GET'} ${req.url ?? '/'} HTTP/1.1`]
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i] ?? ''
      if (name.toLowerCase() !== HEADER) lines.push(`${name}: ${req.rawHeaders[i + 1] ?? ''}`)
    }
    lines.push(`${HEADER}: ${login}`)
    const up = net.connect(
      { host: '127.0.0.1', port: api.port, localAddress: GATEWAY_PEER },
      () => {
        up.write(`${lines.join('\r\n')}\r\n\r\n`)
        if (head.length > 0) up.write(head)
        socket.pipe(up).pipe(socket)
      },
    )
    up.on('error', () => socket.destroy())
    up.on('close', () => socket.destroy())
    socket.on('error', () => up.destroy())
    socket.on('close', () => up.destroy())
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as net.AddressInfo
  return {
    url: `http://127.0.0.1:${String(port)}`,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of upgraded) socket.destroy()
        server.closeAllConnections()
        server.close(() => {
          resolve()
        })
      }),
  }
}

/** A login no other test or run uses. */
const newLogin = () => `e2e.gateway.${crypto.randomUUID().slice(0, 8)}`

/** An invite bound to `login`, accepted through the gateway: a password-less member. */
async function gatewayMember(owner: Client, api: TrustedApi, login: string) {
  const res = await owner.post('/invites', { workspaceRole: 'member', externalLogin: login })
  await expectStatus(res, 201)
  const { token, invite } = createdInviteSchema.parse(await res.json())
  expect(invite.externalLogin).toBe(login)
  const accepted = await send(api, {
    method: 'POST',
    path: `/v1/auth/invites/${token}`,
    from: GATEWAY_PEER,
    headers: { [HEADER]: login },
    body: { name: `Gateway ${login}`, email: `${login}@example.com` },
  })
  expectAnswer(accepted, 201)
  return acceptedInviteSchema.parse(JSON.parse(accepted.body)).principalId
}

const it = test.extend<object, { trustedApi: TrustedApi }>({
  trustedApi: [
    // eslint-disable-next-line no-empty-pattern -- Playwright reads the fixtures from the pattern
    async ({}, use) => {
      const { api, child } = await startTrustedApi()
      try {
        await use(api)
      } finally {
        const exited = new Promise((resolve) => child.once('exit', resolve))
        child.kill('SIGTERM')
        await exited
      }
    },
    { scope: 'worker', timeout: 90_000 },
  ],
})

// The gateway API needs DATABASE_URL, as the API the suite starts does. Locally, without it,
// these tests are skipped; in CI a missing one fails them, so D72's coverage can't vanish quietly.
if (process.env['CI'] && !process.env['DATABASE_URL']) {
  throw new Error('trusted-header.spec.ts: DATABASE_URL must be set in CI for the gateway API.')
}
it.skip(!process.env['DATABASE_URL'], 'The gateway API needs DATABASE_URL.')

it('a gateway login joins by a bound invite, signs in only from the gateway, and never on /mcp', async ({
  as,
  trustedApi,
}) => {
  const owner = as('owner')
  const login = newLogin()
  const fromGateway = { from: GATEWAY_PEER, headers: { [HEADER]: login } }

  // Before the invite, the login is nobody: 401, and no account is made for it.
  expectAnswer(await send(trustedApi, { path: '/v1/me', ...fromGateway }), 401)

  const principalId = await gatewayMember(owner, trustedApi, login)
  try {
    // From the gateway the header signs the person in, with no cookie.
    const me = await send(trustedApi, { path: '/v1/me', ...fromGateway })
    expectAnswer(me, 200)
    const parsed = meSchema.parse(JSON.parse(me.body))
    expect(parsed.kind).toBe('person')
    if (parsed.kind === 'person') {
      expect(parsed.memberships.map((m) => [m.workspace.id, m.workspaceRole])).toEqual([
        [WS, 'member'],
      ])
    }

    // The same header from any other peer is ignored, so it signs nobody in.
    expectAnswer(await send(trustedApi, { path: '/v1/me', headers: { [HEADER]: login } }), 401)
    // The login is compared exactly, and must be a login 16bit takes.
    expectAnswer(
      await send(trustedApi, {
        path: '/v1/me',
        from: GATEWAY_PEER,
        headers: { [HEADER]: login.toUpperCase() },
      }),
      401,
    )
    // With an Authorization header too, it is refused as a cookie with one is (D49).
    expectAnswer(
      await send(trustedApi, {
        path: '/v1/me',
        from: GATEWAY_PEER,
        headers: { [HEADER]: login, authorization: 'Bearer 16b_not-a-key' },
      }),
      400,
    )

    // Writes follow the cookie's CSRF rule: another site's page is refused, a plain client not.
    const hub = await gapHub(owner, 'gateway')
    await expectStatus(
      await owner.put(`/hubs/${hub.id}/grants/${principalId}`, { hubRole: 'editor' }),
      200,
    )
    const write = (headers: Record<string, string>) =>
      send(trustedApi, {
        method: 'POST',
        path: `/v1/workspaces/${WS}/items`,
        from: GATEWAY_PEER,
        headers: { [HEADER]: login, ...headers },
        body: { folderId: hub.id, values: { [hub.attr.title]: 'through the gateway' } },
      })
    expectAnswer(await write({ origin: 'https://evil.example' }), 403)
    const made = await write({})
    expectAnswer(made, 201)
    expect(JSON.parse(made.body)).toMatchObject({ updatedBy: principalId })

    // `/mcp` never reads the header, whoever sends it (D87): only an agent key signs in there.
    const mcp = await send(trustedApi, {
      method: 'POST',
      path: '/mcp',
      from: GATEWAY_PEER,
      headers: {
        [HEADER]: login,
        host: MCP_HOST,
        accept: 'application/json, text/event-stream',
      },
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    })
    expectAnswer(mcp, 401)
  } finally {
    await expectStatus(await owner.delete(`/members/${principalId}`), 204)
  }

  // Removed from the workspace, the login still signs in, but reaches nothing there.
  expectAnswer(await send(trustedApi, { path: `/v1/workspaces/${WS}/hubs`, ...fromGateway }), 404)
})

it('an invite bound to one login is not another’s, and a login that has an account can’t take a second', async ({
  as,
  trustedApi,
}) => {
  const owner = as('owner')
  const login = newLogin()
  const res = await owner.post('/invites', { workspaceRole: 'member', externalLogin: login })
  await expectStatus(res, 201)
  const { token } = createdInviteSchema.parse(await res.json())
  const accept = (as_: string, body: unknown, from = GATEWAY_PEER) =>
    send(trustedApi, {
      method: 'POST',
      path: `/v1/auth/invites/${token}`,
      from,
      headers: { [HEADER]: as_ },
      body,
    })
  const person = { name: 'Gateway person', email: `${login}@example.com` }

  // Another login: as if there were no invite. Not from the gateway: no login at all.
  expectAnswer(await accept(newLogin(), person), 404)
  expectAnswer(await accept(login, person, '127.0.0.1'), 401)
  // A password through the gateway is refused; without an email header, an email is needed.
  expectAnswer(await accept(login, { ...person, password: 'e2e-password-123456' }), 400)
  expectAnswer(await accept(login, { name: person.name }), 400)

  const ok = await accept(login, person)
  expectAnswer(ok, 201)
  const { principalId } = acceptedInviteSchema.parse(JSON.parse(ok.body))
  try {
    // The login has an account now: the password-less form says so, and {} finds the invite
    // used.
    const again = await accept(login, person)
    expectAnswer(again, 409)
    expect(JSON.parse(again.body)).toMatchObject({ error: 'login_taken' })
    expectAnswer(await accept(login, {}), 404)
    // A second invite for the same login can't make a second account for it.
    const reinvite = await owner.post('/invites', { workspaceRole: 'member', externalLogin: login })
    await expectStatus(reinvite, 201)
    const second = createdInviteSchema.parse(await reinvite.json())
    const taken = await send(trustedApi, {
      method: 'POST',
      path: `/v1/auth/invites/${second.token}`,
      from: GATEWAY_PEER,
      headers: { [HEADER]: login },
      body: person,
    })
    expectAnswer(taken, 409)
    expect(JSON.parse(taken.body)).toMatchObject({ error: 'login_taken' })
    // Accepting it as the account it has, with {}, finds it already in the workspace.
    const joined = await send(trustedApi, {
      method: 'POST',
      path: `/v1/auth/invites/${second.token}`,
      from: GATEWAY_PEER,
      headers: { [HEADER]: login },
      body: {},
    })
    expectAnswer(joined, 409)
    expect(JSON.parse(joined.body)).toMatchObject({ error: 'already_member' })
  } finally {
    await expectStatus(await owner.delete(`/members/${principalId}`), 204)
  }
})

it('a person behind the gateway opens the app with no sign-in and sees changes live; without it, sign-in', async ({
  as,
  trustedApi,
  pageWithSession,
  baseURL,
}) => {
  const owner = as('owner')
  const login = newLogin()
  const principalId = await gatewayMember(owner, trustedApi, login)
  const gateway = await startGateway(trustedApi, new URL(baseURL ?? ''), login)
  try {
    const hub = await gapHub(owner, 'gateway browser')
    await expectStatus(
      await owner.put(`/hubs/${hub.id}/grants/${principalId}`, { hubRole: 'viewer' }),
      200,
    )
    const title = `Seen through the gateway ${crypto.randomUUID().slice(0, 8)}`
    const item = await createItem(owner, {
      folderId: hub.id,
      values: { [hub.attr.title]: title, [hub.attr.stage]: 'todo' },
    })

    // No cookie in this browser: the gateway signs every request in.
    const page = await pageWithSession(null)
    const feed = new Promise<void>((resolve) => {
      page.on('websocket', (ws) => {
        if (!ws.url().endsWith('/feed')) return
        ws.on('framereceived', (frame) => {
          if (String(frame.payload).includes('"type":"changes"')) resolve()
        })
      })
    })
    await page.goto(`${gateway.url}${hubPath(hub.id)}`)
    const row = itemsTable(page, hub.name).getByRole('row').filter({ hasText: title })
    await expect(row.getByRole('cell', { name: 'To do', exact: true })).toBeVisible()
    expect(new URL(page.url()).pathname).toBe(hubPath(hub.id))

    // The feed works through the gateway too: a change shows within 2 s, without a reload.
    await feed
    await patchItem(owner, item, { values: { [hub.attr.stage]: 'done' } })
    await expect(row.getByRole('cell', { name: 'Done', exact: true })).toBeVisible({
      timeout: 2_000,
    })

    // The same browser straight to the app, past the gateway, is nobody: it is sent to sign in.
    const direct = await pageWithSession(null)
    await direct.goto(hubPath(hub.id))
    await expect(direct).toHaveURL(/\/sign-in/)
    await expect(direct.getByRole('button', { name: 'Sign in' })).toBeVisible()
  } finally {
    await gateway.close()
    await expectStatus(await owner.delete(`/members/${principalId}`), 204)
  }
})
