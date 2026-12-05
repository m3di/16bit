import {
  createdWebhookSchema,
  parseWebhookSignature,
  WEBHOOK_SIGNATURE_HEADER,
  webhookSchema,
  type CreatedWebhook,
  type CreateWebhook,
} from '@16bit/core'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Page, ViewportSize } from '@playwright/test'
import { stateFile, type Person } from './auth-state.ts'
import { Client, expect, expectStatus, NO_STATE, test } from './roles.ts'

// M7-09 wave 2 (BLD-67): webhooks against a real API process with them on, as an operator runs
// it. The suite's own API has no `WEBHOOK_SECRET_KEY`, so it neither creates nor delivers them.
// Each worker that runs a webhook spec starts a second API here, on a free port, with:
//
// - `WEBHOOK_SECRET_KEY`: one fixed test key for every worker. Every API with a key runs the
//   delivery loop and leases any webhook in the database (0022), so a webhook created through
//   one worker's API may be sent by another's: they must all decrypt its secret.
// - `WEBHOOK_ALLOW_PRIVATE=1`, so receivers can listen on 127.0.0.1.
// - `NODE_EXTRA_CA_CERTS`: one self-signed certificate for 127.0.0.1, shared by every worker for
//   the same reason, made once with `openssl` into gitignored `e2e/.auth/`. Webhook hosts resolve
//   through DNS only, never /etc/hosts (.env.example), so receivers use the IP literal, which
//   the certificate names as a subject alternative name.
//
// Receivers are HTTPS servers inside the test. For the browser, a small gateway puts the web dev
// server and this API on one origin: `/v1` (and the feed's upgrade) to the API, the rest to the
// dev server, as the dev server's own proxy does for the suite's API.

/** Test only: the key every worker's webhook API encrypts signing secrets with. Not a secret. */
const TEST_SECRET_KEY = createHash('sha256').update('16bit e2e webhooks').digest('hex')

const API_ENTRY = fileURLToPath(new URL('../../../apps/api/src/server.ts', import.meta.url))
const TLS_DIR = fileURLToPath(new URL('../../.auth/webhook-tls', import.meta.url))

export interface Tls {
  cert: string
  key: string
  certFile: string
}

/**
 * The shared receiver certificate, made on first use. Made in a directory of its own and renamed
 * into place, so two workers starting at once never read a half-written one.
 */
export function receiverTls(): Tls {
  const certFile = join(TLS_DIR, 'cert.pem')
  const keyFile = join(TLS_DIR, 'key.pem')
  if (!existsSync(certFile)) {
    mkdirSync(join(TLS_DIR, '..'), { recursive: true })
    const tmp = mkdtempSync(`${TLS_DIR}-`)
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-days',
        '3650',
        '-subj',
        '/CN=127.0.0.1',
        '-addext',
        'subjectAltName=IP:127.0.0.1',
        '-keyout',
        join(tmp, 'key.pem'),
        '-out',
        join(tmp, 'cert.pem'),
      ],
      { stdio: 'pipe' },
    )
    try {
      renameSync(tmp, TLS_DIR)
    } catch {
      // Another worker got there first: use its certificate.
      rmSync(tmp, { recursive: true, force: true })
    }
  }
  return { cert: readFileSync(certFile, 'utf8'), key: readFileSync(keyFile, 'utf8'), certFile }
}

export interface WebhookApi {
  url: string
  port: number
}

/** Starts the API with webhooks on and resolves once it listens. */
async function startWebhookApi(tls: Tls): Promise<{ api: WebhookApi; child: ChildProcess }> {
  const child = spawn(process.execPath, [API_ENTRY], {
    cwd: fileURLToPath(new URL('../../../apps/api/', import.meta.url)),
    env: {
      ...process.env,
      PORT: '0',
      HOST: '127.0.0.1',
      WEBHOOK_SECRET_KEY: TEST_SECRET_KEY,
      WEBHOOK_ALLOW_PRIVATE: '1',
      NODE_EXTRA_CA_CERTS: tls.certFile,
      // The API never holds the owner's URL, and serves no web app here.
      MIGRATION_DATABASE_URL: '',
      WEB_ROOT: '',
      SIGN_IN_LIMIT_PER_IP: '10000',
      // A worker's few tests need few connections; the suite's own API keeps the default.
      DATABASE_POOL_MAX: '4',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => {
      // Never leave a half-started API behind.
      child.kill('SIGKILL')
      reject(new Error(`The webhook API did not start in 60 s:\n${output}`))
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
      reject(new Error(`The webhook API exited with ${String(code)}:\n${output}`))
    })
  })
  // Keep draining its output, so a full pipe never stalls it.
  child.stdout.resume()
  child.stderr.resume()
  return { api: { port, url: `http://127.0.0.1:${String(port)}` }, child }
}

/**
 * Stops the API: SIGTERM, then SIGKILL if it hasn't exited in 10 s (its shutdown drains first).
 * One that already exited, such as after a crash, is not waited for.
 */
async function stopApi(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise<void>((resolve) =>
    child.once('exit', () => {
      resolve()
    }),
  )
  child.kill('SIGTERM')
  const timer = setTimeout(() => child.kill('SIGKILL'), 10_000)
  await exited
  clearTimeout(timer)
}

/** One request a receiver got. Header names are lowercase. */
export interface Received {
  headers: http.IncomingHttpHeaders
  body: string
  at: number
}

export interface Receiver {
  /** `https://127.0.0.1:<port><path>`. */
  url: (path?: string) => string
  received: Received[]
  /** The status the next requests are answered with (200 unless set). */
  answer: (status: number) => void
  close: () => Promise<void>
}

async function startReceiver(tls: Tls): Promise<Receiver> {
  const received: Received[] = []
  let status = 200
  const server = https.createServer({ cert: tls.cert, key: tls.key }, (req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      received.push({
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
        at: Date.now(),
      })
      res.writeHead(status, { 'content-type': 'text/plain' })
      res.end('ok')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as net.AddressInfo
  return {
    url: (path = '/hook') => `https://127.0.0.1:${String(port)}${path}`,
    received,
    answer: (s) => {
      status = s
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => {
          resolve()
        })
      }),
  }
}

/**
 * One origin for the browser: `/v1` and the feed's upgrade to the webhook API, everything else
 * to the web dev server (with its own Host, as it expects).
 */
async function startGateway(api: WebhookApi, web: URL) {
  const toApi = (url: string | undefined) => url === '/v1' || (url ?? '').startsWith('/v1/')
  const server = http.createServer((req, res) => {
    const api_ = toApi(req.url)
    const headers = { ...req.headers }
    if (!api_) headers['host'] = web.host
    const upstream = http.request(
      {
        host: api_ ? '127.0.0.1' : web.hostname,
        port: api_ ? api.port : Number(web.port),
        method: req.method,
        path: req.url,
        headers,
      },
      (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers)
        up.pipe(res)
      },
    )
    upstream.on('error', () => res.destroy())
    req.pipe(upstream)
  })
  const upgraded = new Set<net.Socket>()
  server.on('upgrade', (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
    upgraded.add(socket)
    socket.on('close', () => upgraded.delete(socket))
    // The dev server's own socket isn't forwarded; its client falls back to its direct address.
    if (!toApi(req.url)) {
      socket.destroy()
      return
    }
    const lines = [`${req.method ?? 'GET'} ${req.url ?? '/'} HTTP/1.1`]
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      lines.push(`${req.rawHeaders[i] ?? ''}: ${req.rawHeaders[i + 1] ?? ''}`)
    }
    const up = net.connect({ host: '127.0.0.1', port: api.port }, () => {
      up.write(`${lines.join('\r\n')}\r\n\r\n`)
      if (head.length > 0) up.write(head)
      socket.pipe(up).pipe(socket)
    })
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

function sid(person: Person): string {
  const state = JSON.parse(readFileSync(stateFile(person), 'utf8')) as {
    cookies: { name: string; value: string }[]
  }
  const cookie = state.cookies.find((c) => c.name === 'sid')
  if (!cookie) throw new Error(`No session cookie for ${person}; did auth.setup.ts run?`)
  return cookie.value
}

/** Checks a request's signature against these secrets: every `v1=` must match one, in order. */
export function signedWith(request: Received, secrets: readonly string[]): boolean {
  const header = request.headers[WEBHOOK_SIGNATURE_HEADER.toLowerCase()]
  if (typeof header !== 'string') return false
  const parsed = parseWebhookSignature(header)
  if (!parsed || parsed.signatures.length !== secrets.length) return false
  return secrets.every((secret, i) => {
    const expected = createHmac('sha256', secret)
      .update(`${String(parsed.timestamp)}.${request.body}`)
      .digest()
    return timingSafeEqual(expected, Buffer.from(parsed.signatures[i] ?? '', 'hex'))
  })
}

/** The signature's timestamp, in seconds. */
export function signedAt(request: Received): number {
  const header = request.headers[WEBHOOK_SIGNATURE_HEADER.toLowerCase()]
  const parsed = typeof header === 'string' ? parseWebhookSignature(header) : null
  if (!parsed) throw new Error(`No valid signature header: ${String(header)}`)
  return parsed.timestamp
}

export interface Hooks {
  /** The webhook API's origin, for clients the test makes itself. */
  apiUrl: string
  /** The webhook API as the owner, Mina, Leo or Ivy. */
  as: (person: 'owner' | 'mina' | 'leo' | 'ivy') => Client
  /** The webhook API with this session cookie: an invited person's. */
  session: (cookie: string) => Promise<Client>
  /** Creates a webhook (201) as `client`; deleted when the test ends. */
  create: (client: Client, hubId: string, body: CreateWebhook) => Promise<CreatedWebhook>
  /** A new HTTPS receiver on 127.0.0.1; closed when the test ends. */
  receiver: () => Promise<Receiver>
  /** A browser page for a seeded person, on one origin with the web app and the webhook API. */
  page: (person: Person, viewport?: ViewportSize) => Promise<Page>
}

export const it = test.extend<{ hooks: Hooks }, { webhookApi: WebhookApi; tls: Tls }>({
  tls: [
    // eslint-disable-next-line no-empty-pattern -- Playwright reads the fixtures from the pattern
    async ({}, use) => {
      await use(receiverTls())
    },
    { scope: 'worker' },
  ],
  webhookApi: [
    async ({ tls }, use) => {
      const { api, child } = await startWebhookApi(tls)
      try {
        await use(api)
      } finally {
        await stopApi(child)
      }
    },
    { scope: 'worker', timeout: 90_000 },
  ],
  hooks: async ({ webhookApi, tls, playwright, browser, baseURL }, use) => {
    const contexts: { dispose(): Promise<void> }[] = []
    const pages: { close(): Promise<void> }[] = []
    const receivers: Receiver[] = []
    const gateways: { close(): Promise<void> }[] = []
    const made: { client: Client; id: string }[] = []
    const clients = new Map<string, Client>()

    const clientFor = async (cookie: string): Promise<Client> => {
      const known = clients.get(cookie)
      if (known) return known
      return playwright.request
        .newContext({
          baseURL: webhookApi.url,
          storageState: NO_STATE,
          extraHTTPHeaders: { Cookie: `sid=${cookie}` },
        })
        .then((request) => {
          contexts.push(request)
          const client = new Client(request)
          clients.set(cookie, client)
          return client
        })
    }
    // Made up front for the seeded people, so `as()` needs no await.
    for (const person of ['owner', 'mina', 'leo', 'ivy'] as const) await clientFor(sid(person))

    const hooks: Hooks = {
      apiUrl: webhookApi.url,
      as: (person) => clients.get(sid(person)) as Client,
      session: clientFor,
      create: async (client, hubId, body) => {
        const res = await client.post(`/hubs/${hubId}/webhooks`, body)
        await expectStatus(res, 201)
        const created = createdWebhookSchema.parse(await res.json())
        made.push({ client, id: created.webhook.id })
        return created
      },
      receiver: async () => {
        const r = await startReceiver(tls)
        receivers.push(r)
        return r
      },
      page: async (person, viewport) => {
        const gateway = await startGateway(webhookApi, new URL(baseURL ?? ''))
        gateways.push(gateway)
        const context = await browser.newContext({
          baseURL: gateway.url,
          storageState: NO_STATE,
          ...(viewport ? { viewport } : {}),
        })
        pages.push(context)
        await context.addCookies([
          { name: 'sid', value: sid(person), url: gateway.url, httpOnly: true },
        ])
        return context.newPage()
      },
    }
    await use(hooks)

    // Webhooks a test leaves behind would keep trying their closed receivers. The creator may
    // have lost hub admin (a webhook then reads as missing to them), so the owner, hub admin of
    // every hub a spec makes, tries next; only the owner's 404 means it is gone.
    const owner = clients.get(sid('owner')) as Client
    for (const { client, id } of made) {
      const tries = client === owner ? [owner] : [client, owner]
      let deleted = false
      for (const c of tries) {
        const res = await c.get(`/webhooks/${id}`)
        if (res.status() !== 200) continue
        const { version } = webhookSchema.parse(await res.json())
        const del = await c.delete(`/webhooks/${id}?version=${String(version)}`)
        expect([204, 404]).toContain(del.status())
        deleted = true
        break
      }
      if (!deleted) await expectStatus(await owner.get(`/webhooks/${id}`), 404)
    }
    await Promise.all(pages.map((p) => p.close()))
    await Promise.all(gateways.map((g) => g.close()))
    await Promise.all(receivers.map((r) => r.close()))
    await Promise.all(contexts.map((c) => c.dispose()))
  },
})

export { expect, expectStatus }
