import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createSocket } from 'node:dgram'
import {
  caresResolver,
  isRefusedAddress,
  resolveWebhookAddress,
  sendWebhook,
  WebhookAddressError,
  type Resolver,
} from './send.ts'

// The HTTPS sender (D109): which addresses are refused, that the connection goes to the address
// that was checked, and what comes back from a real TLS receiver on loopback, whose certificate
// is made for the test with `openssl` (present on CI runners and in the Node image).

describe('refused addresses', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    '::1',
    '::',
    'fe80::1',
    'fd00::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:a00:1',
    '0:0:0:0:0:ffff:7f00:1',
    '64:ff9b::a00:1',
    '::a00:1', // IPv4-compatible
    '::7f00:1',
    '::ffff:0:a00:1', // IPv4-translated
    '2002:a00:1::1', // 6to4
    '2001:0:a00:1::1', // Teredo
    'not an address',
  ])('refuses %s', (address) => {
    expect(isRefusedAddress(address)).toBe(true)
  })

  it.each([
    '93.184.215.14',
    '8.8.8.8',
    '172.32.0.1',
    '2606:2800:21f:cb07:6820:80da:af6b:8b2c',
    '2a00:1450:4001:80b::200e',
    '2001:4860:4860::8888',
  ])('allows %s', (address) => {
    expect(isRefusedAddress(address)).toBe(false)
  })

  it('refuses a host when any of its addresses is refused, or it does not resolve', async () => {
    const resolve: Resolver = (host) =>
      host === 'mixed.test'
        ? Promise.resolve([
            { address: '93.184.215.14', family: 4 },
            { address: '10.0.0.1', family: 4 },
          ])
        : Promise.resolve([])
    const refused = resolveWebhookAddress(new URL('https://mixed.test/'), {
      allowPrivate: false,
      resolve,
    })
    await expect(refused).rejects.toThrow(WebhookAddressError)
    // Never says where the name points, nor tells a refused address from no address at all.
    const message = await refused.catch((error: unknown) => (error as Error).message)
    expect(message).toBe('The host mixed.test does not resolve to an address webhooks may reach')
    await expect(
      resolveWebhookAddress(new URL('https://nowhere.test/'), { allowPrivate: false, resolve }),
    ).rejects.toThrow('The host nowhere.test does not resolve to an address webhooks may reach')
    expect(
      await resolveWebhookAddress(new URL('https://mixed.test/'), { allowPrivate: true, resolve }),
    ).toEqual({ address: '93.184.215.14', family: 4 })
    expect(
      await resolveWebhookAddress(new URL('https://[::ffff:127.0.0.1]/'), {
        allowPrivate: true,
      }),
    ).toEqual({ address: '127.0.0.1', family: 4 })
  })
})

describe('a DNS lookup that never answers', () => {
  it('is cut off at the deadline, by the race and by c-ares on a silent nameserver', async () => {
    const never: Resolver = () => new Promise(() => {})
    let cancelled = false
    const watched: Resolver = (_host, _ms, signal) =>
      new Promise(() => {
        signal.addEventListener('abort', () => (cancelled = true))
      })
    let started = Date.now()
    const error = await resolveWebhookAddress(new URL('https://slow.test/'), {
      allowPrivate: false,
      resolve: watched,
      timeoutMs: 200,
    }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(WebhookAddressError)
    expect((error as WebhookAddressError).timedOut).toBe(true)
    expect(Date.now() - started).toBeLessThan(1000)
    // The lookup is told to stop when the deadline wins.
    expect(cancelled).toBe(true)

    started = Date.now()
    expect(
      await sendWebhook(
        { url: 'https://slow.test/hook', headers: {}, body: '{}' },
        { allowPrivate: false, resolve: never, timeoutMs: 200 },
      ),
    ).toEqual({ status: null, error: 'Timed out' })
    expect(Date.now() - started).toBeLessThan(1000)

    // The real resolver, pointed at a nameserver that reads every query and answers none.
    const silent = createSocket('udp4')
    silent.on('message', () => {})
    await new Promise<void>((done) => silent.bind(0, '127.0.0.1', done))
    try {
      const resolve = caresResolver([`127.0.0.1:${String(silent.address().port)}`])
      started = Date.now()
      expect(
        await sendWebhook(
          { url: 'https://slow.test/hook', headers: {}, body: '{}' },
          { allowPrivate: false, resolve, timeoutMs: 300 },
        ),
      ).toEqual({ status: null, error: 'Timed out' })
      expect(Date.now() - started).toBeLessThan(2000)
    } finally {
      silent.close()
    }
  })
})

describe('sending to a TLS receiver', () => {
  let dir: string
  let server: Server
  let port: number
  let cert: Buffer
  const seen: { path: string; headers: Record<string, unknown>; body: string }[] = []
  let reply: (res: import('node:http').ServerResponse) => void = (res) => res.end()

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'webhook-tls-'))
    // A self-signed certificate for the name `hook.test` only, not for 127.0.0.1.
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
        '1',
        '-subj',
        '/CN=hook.test',
        '-addext',
        'subjectAltName=DNS:hook.test',
        '-keyout',
        join(dir, 'key.pem'),
        '-out',
        join(dir, 'cert.pem'),
      ],
      { stdio: 'ignore' },
    )
    cert = readFileSync(join(dir, 'cert.pem'))
    server = createServer({ key: readFileSync(join(dir, 'key.pem')), cert }, (req, res) => {
      let body = ''
      req.on('data', (c: Buffer) => (body += c.toString()))
      req.on('end', () => {
        seen.push({ path: req.url ?? '', headers: req.headers, body })
        reply(res)
      })
    })
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    port = (server.address() as AddressInfo).port
  })

  afterAll(async () => {
    server.closeAllConnections()
    await new Promise((done) => server.close(done))
    rmSync(dir, { recursive: true, force: true })
  })

  /** `hook.test` resolves to the loopback receiver; the lookup is counted. */
  let lookups = 0
  const resolve: Resolver = () => {
    lookups++
    return Promise.resolve([{ address: '127.0.0.1', family: 4 }])
  }
  const request = (path = '/hook?x=1') => ({
    url: `https://hook.test:${String(port)}${path}`,
    headers: { '16bit-Seq': '7' },
    body: '{"seq":7}',
  })

  it('posts the body and headers to the checked address, verifying TLS by name', async () => {
    seen.length = 0
    lookups = 0
    reply = (res) => {
      res.statusCode = 202
      res.end('ignored')
    }
    const answer = await sendWebhook(request(), { allowPrivate: true, resolve, ca: cert })
    expect(answer).toEqual({ status: 202 })
    expect(lookups).toBe(1)
    expect(seen[0]).toMatchObject({ path: '/hook?x=1', body: '{"seq":7}' })
    expect(seen[0]?.headers).toMatchObject({
      '16bit-seq': '7',
      'content-type': 'application/json',
      host: `hook.test:${String(port)}`,
    })
  })

  it('does not follow a redirect', async () => {
    seen.length = 0
    reply = (res) => {
      res.statusCode = 301
      res.setHeader('location', `https://hook.test:${String(port)}/elsewhere`)
      res.end()
    }
    expect(await sendWebhook(request(), { allowPrivate: true, resolve, ca: cert })).toEqual({
      status: 301,
    })
    expect(seen).toHaveLength(1)
  })

  it('refuses a loopback receiver unless private addresses are allowed, without connecting', async () => {
    seen.length = 0
    const answer = await sendWebhook(request(), { allowPrivate: false, resolve, ca: cert })
    expect(answer.status).toBeNull()
    // The delivery log shows this: the host, never where it points.
    expect(answer).toEqual({
      status: null,
      error: 'The host hook.test does not resolve to an address webhooks may reach',
    })
    expect(seen).toHaveLength(0)
  })

  it('fails on a certificate for another name, and on an untrusted one', async () => {
    const byIp = await sendWebhook(
      { ...request(), url: `https://127.0.0.1:${String(port)}/hook` },
      { allowPrivate: true, ca: cert },
    )
    expect(byIp.status).toBeNull()
    const untrusted = await sendWebhook(request(), { allowPrivate: true, resolve })
    expect(untrusted.status).toBeNull()
  })

  it('gives up after the timeout', async () => {
    reply = () => {} // never answers
    const answer = await sendWebhook(request(), {
      allowPrivate: true,
      resolve,
      ca: cert,
      timeoutMs: 300,
    })
    expect(answer).toEqual({ status: null, error: 'Timed out' })
  })
})
