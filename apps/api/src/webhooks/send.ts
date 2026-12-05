import { Resolver as DnsResolver } from 'node:dns/promises'
import { request as httpsRequest } from 'node:https'
import { BlockList, isIP, type LookupFunction } from 'node:net'
import { WEBHOOK_TIMEOUT_MS } from '@16bit/core'

// Sending one webhook request (D109): https only, to an address checked after DNS resolution,
// connecting to that very address (so a second lookup can't answer differently: DNS
// rebinding), with TLS still verified against the URL's host name. No redirects: a 3xx is an
// answer like any other non-2xx. The whole request, the DNS lookup and the connection included,
// is abandoned after `WEBHOOK_TIMEOUT_MS`. The answer's body is never read.
//
// The lookup goes through c-ares (`dns.promises.Resolver`), not `dns.lookup`: `getaddrinfo` runs
// on libuv's 4-thread pool, which password hashing shares, can't be cancelled, and retries for
// as long as the system resolver likes, so a hub admin's slow nameserver could hold those
// threads. c-ares runs on the event loop, with one try and the deadline as its timeout, and the
// deadline is raced besides. It reads no /etc/hosts, so only DNS names resolve.
//
// No message names the address a host resolved to, or tells "doesn't resolve" from "resolves
// somewhere refused": messages reach hub admins (the 422, the delivery log), and the server's
// resolver must not tell them which internal names exist or where they point.

/** Addresses a webhook may not reach unless the operator sets `WEBHOOK_ALLOW_PRIVATE=1`. */
const REFUSED = new BlockList()
for (const [net, prefix] of [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, broadcast
] as const) {
  REFUSED.addSubnet(net, prefix, 'ipv4')
}
// IPv4-mapped addresses (`::ffff:a.b.c.d`) are decoded by `unmapped` and checked as IPv4. A
// `::ffff:0:0/96` subnet here would match every IPv4 address, since BlockList maps them into it.
for (const [net, prefix] of [
  ['::', 96], // unspecified, loopback, IPv4-compatible `::a.b.c.d`
  ['::ffff:0:0:0', 96], // IPv4-translated (SIIT)
  ['64:ff9b::', 96], // NAT64, which can reach any IPv4 address
  ['64:ff9b:1::', 48], // local NAT64
  ['100::', 64], // discard
  ['2001::', 32], // Teredo, which embeds an IPv4 address
  ['2002::', 16], // 6to4, which embeds an IPv4 address
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local (deprecated)
  ['ff00::', 8], // multicast
] as const) {
  REFUSED.addSubnet(net, prefix, 'ipv6')
}

export interface ResolvedAddress {
  address: string
  family: 4 | 6
}

/** An IPv4-mapped IPv6 address (`::ffff:10.0.0.1`) as the IPv4 address it is. */
function unmapped(raw: string, family: 4 | 6): ResolvedAddress {
  if (family === 4) return { address: raw, family }
  // Canonical form first, so every spelling of a mapped address meets the patterns below.
  // A zone ID (`fe80::1%eth0`) doesn't parse; the address is then checked as written.
  const address = URL.canParse(`http://[${raw}]/`)
    ? new URL(`http://[${raw}]/`).hostname.slice(1, -1)
    : raw
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)
  if (dotted?.[1]) return { address: dotted[1], family: 4 }
  // The form WHATWG URLs normalise it to: `[::ffff:127.0.0.1]` becomes `[::ffff:7f00:1]`.
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address)
  if (hex?.[1] && hex[2]) {
    const [hi, lo] = [parseInt(hex[1], 16), parseInt(hex[2], 16)]
    return { address: [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.'), family: 4 }
  }
  return { address, family }
}

/** True when a webhook may not connect to `address` without `WEBHOOK_ALLOW_PRIVATE=1`. */
export function isRefusedAddress(address: string): boolean {
  const family = isIP(address)
  if (family !== 4 && family !== 6) return true
  const a = unmapped(address, family)
  return REFUSED.check(a.address, a.family === 4 ? 'ipv4' : 'ipv6')
}

/**
 * A URL that can't be sent to: its host doesn't resolve, resolves to a refused address, or
 * didn't answer in time (`timedOut`). The message never says which, nor names an address.
 */
export class WebhookAddressError extends Error {
  readonly timedOut: boolean
  constructor(host: string, timedOut = false) {
    super(`The host ${host} does not resolve to an address webhooks may reach`)
    this.timedOut = timedOut
  }
}

/**
 * The host's addresses within `timeoutMs` (empty: no such name); rejects on a timeout. `signal`
 * aborts when the deadline wins the race, so the lookup can stop there.
 */
export type Resolver = (
  host: string,
  timeoutMs: number,
  signal: AbortSignal,
) => Promise<ResolvedAddress[]>

class DnsTimeout extends Error {}

/**
 * c-ares: A and AAAA side by side, one try each, at most `timeoutMs` per query. `servers`
 * replaces the system's nameservers (tests).
 */
export function caresResolver(servers?: string[]): Resolver {
  return async (host, timeoutMs, signal) => {
    const resolver = new DnsResolver({ timeout: Math.max(1, Math.ceil(timeoutMs)), tries: 1 })
    if (servers) resolver.setServers(servers)
    // When the deadline wins the race, stop the queries instead of leaving them to time out.
    signal.addEventListener(
      'abort',
      () => {
        resolver.cancel()
      },
      { once: true },
    )
    const answers = await Promise.allSettled([resolver.resolve4(host), resolver.resolve6(host)])
    const addresses: ResolvedAddress[] = []
    let timedOut = false
    for (const [i, answer] of answers.entries()) {
      if (answer.status === 'fulfilled') {
        for (const address of answer.value) addresses.push({ address, family: i === 0 ? 4 : 6 })
      } else if ((answer.reason as { code?: unknown }).code === 'ETIMEOUT') {
        timedOut = true
      }
    }
    // One family answering is enough; nothing answering in time is a timeout, not "no name".
    if (addresses.length === 0 && timedOut) throw new DnsTimeout()
    return addresses
  }
}

const systemResolver = caresResolver()

/**
 * `start(signal)`, or a `DnsTimeout` once `ms` have passed, whichever comes first. When the
 * deadline wins, `signal` aborts, so the work can be cancelled.
 */
function withDeadline<T>(start: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  const controller = new AbortController()
  let timer: NodeJS.Timeout | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(new DnsTimeout())
    }, ms)
  })
  const promise = start(controller.signal)
  return Promise.race([promise, deadline]).finally(() => {
    clearTimeout(timer)
  })
}

/** The URL's host without the brackets of an IPv6 literal. */
const hostOf = (url: URL) => url.hostname.replace(/^\[(.*)\]$/, '$1')

export interface ResolveOptions {
  allowPrivate: boolean
  /** Tests only: a resolver instead of c-ares on the system's nameservers. */
  resolve?: Resolver | undefined
  /** How long the lookup may take: `WEBHOOK_TIMEOUT_MS` unless lowered. */
  timeoutMs?: number | undefined
}

/**
 * The address to connect to for `url`: the first its host resolves to, after checking that
 * none of them is refused (one bad answer among good ones is still a rebinding risk). Throws
 * `WebhookAddressError` when the host doesn't resolve in time or an address is refused.
 */
export async function resolveWebhookAddress(
  url: URL,
  options: ResolveOptions,
): Promise<ResolvedAddress> {
  const host = hostOf(url)
  let addresses: ResolvedAddress[]
  const literal = isIP(host)
  if (literal === 4 || literal === 6) {
    addresses = [{ address: host, family: literal }]
  } else {
    const ms = options.timeoutMs ?? WEBHOOK_TIMEOUT_MS
    try {
      const resolve = options.resolve ?? systemResolver
      addresses = await withDeadline((signal) => resolve(host, ms, signal), ms)
    } catch (error) {
      throw new WebhookAddressError(host, error instanceof DnsTimeout)
    }
  }
  const first = addresses[0]
  if (!first) throw new WebhookAddressError(host)
  if (!options.allowPrivate && addresses.some((a) => isRefusedAddress(a.address))) {
    throw new WebhookAddressError(host)
  }
  return unmapped(first.address, first.family)
}

export interface WebhookRequest {
  url: string
  headers: Record<string, string>
  body: string
}

/** What came back: the status, or no answer and why. */
export type WebhookResponse = { status: number } | { status: null; error: string }

export interface SendOptions {
  allowPrivate: boolean
  /** Tests only: a resolver instead of the system's. */
  resolve?: Resolver | undefined
  /** Tests only: a CA to trust for the receiver's certificate. */
  ca?: string | Buffer | undefined
  /** `WEBHOOK_TIMEOUT_MS` unless lowered in tests: the lookup, connection and answer together. */
  timeoutMs?: number | undefined
}

/** Sends one request. Never throws: a failure is an answer with `status: null`. */
export async function sendWebhook(
  req: WebhookRequest,
  options: SendOptions,
): Promise<WebhookResponse> {
  const url = new URL(req.url)
  if (url.protocol !== 'https:') return { status: null, error: 'Not an https URL' }
  const total = options.timeoutMs ?? WEBHOOK_TIMEOUT_MS
  const started = Date.now()
  let target: ResolvedAddress
  try {
    target = await resolveWebhookAddress(url, { ...options, timeoutMs: total })
  } catch (error) {
    if (error instanceof WebhookAddressError && error.timedOut) {
      return { status: null, error: 'Timed out' }
    }
    return { status: null, error: (error as Error).message }
  }
  // What is left of the one deadline, for the connection and the answer.
  const left = total - (Date.now() - started)
  if (left <= 0) return { status: null, error: 'Timed out' }
  const deadline = AbortSignal.timeout(left)

  // Every lookup the connection makes answers the address checked above.
  const pinned: LookupFunction = (_host, opts, callback) => {
    if (opts.all) callback(null, [target])
    else callback(null, target.address, target.family)
  }
  const host = hostOf(url)
  return new Promise<WebhookResponse>((resolve) => {
    let settled = false
    const settle = (answer: WebhookResponse) => {
      if (settled) return
      settled = true
      resolve(answer)
    }
    const r = httpsRequest(
      {
        method: 'POST',
        host,
        port: url.port || 443,
        path: `${url.pathname}${url.search}`,
        headers: {
          ...req.headers,
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(req.body)),
          'user-agent': '16bit-webhooks/1',
        },
        lookup: pinned,
        // SNI and certificate checks use the URL's name; an IP literal has no SNI.
        ...(isIP(host) === 0 && { servername: host }),
        ...(options.ca !== undefined && { ca: options.ca }),
        agent: false,
        signal: deadline,
      },
      (res) => {
        settle({ status: res.statusCode ?? 0 })
        // Nothing is read from the answer; drop it and the connection.
        res.destroy()
      },
    )
    r.on('error', (error) => {
      settle({
        status: null,
        error: deadline.aborted ? 'Timed out' : error.message.slice(0, 200),
      })
    })
    r.end(req.body)
  })
}
