import { lookup as dnsLookup } from 'node:dns/promises'
import { request as httpsRequest } from 'node:https'
import { BlockList, isIP, type LookupFunction } from 'node:net'
import { WEBHOOK_TIMEOUT_MS } from '@16bit/core'

// Sending one webhook request (D109): https only, to an address checked after DNS resolution,
// connecting to that very address (so a second lookup can't answer differently: DNS
// rebinding), with TLS still verified against the URL's host name. No redirects: a 3xx is an
// answer like any other non-2xx. The whole request, connection included, is abandoned after
// `WEBHOOK_TIMEOUT_MS`. The answer's body is never read.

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
for (const [net, prefix] of [
  ['::', 128], // unspecified
  ['::1', 128], // loopback
  ['64:ff9b::', 96], // NAT64, which can reach any IPv4 address
  ['64:ff9b:1::', 48], // local NAT64
  ['100::', 64], // discard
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

/** Why a URL can't be sent to: its host doesn't resolve, or resolves to a refused address. */
export class WebhookAddressError extends Error {}

export type Resolver = (host: string) => Promise<ResolvedAddress[]>

const systemResolver: Resolver = async (host) =>
  (await dnsLookup(host, { all: true, order: 'verbatim' })).map((a) => ({
    address: a.address,
    family: a.family === 6 ? 6 : 4,
  }))

/** The URL's host without the brackets of an IPv6 literal. */
const hostOf = (url: URL) => url.hostname.replace(/^\[(.*)\]$/, '$1')

/**
 * The address to connect to for `url`: the first its host resolves to, after checking that
 * none of them is refused (one bad answer among good ones is still a rebinding risk). Throws
 * `WebhookAddressError` when the host doesn't resolve or an address is refused.
 */
export async function resolveWebhookAddress(
  url: URL,
  options: { allowPrivate: boolean; resolve?: Resolver | undefined },
): Promise<ResolvedAddress> {
  const host = hostOf(url)
  let addresses: ResolvedAddress[]
  const literal = isIP(host)
  if (literal === 4 || literal === 6) {
    addresses = [{ address: host, family: literal }]
  } else {
    try {
      addresses = await (options.resolve ?? systemResolver)(host)
    } catch {
      throw new WebhookAddressError(`The host ${host} does not resolve`)
    }
  }
  const first = addresses[0]
  if (!first) throw new WebhookAddressError(`The host ${host} does not resolve`)
  if (!options.allowPrivate) {
    const refused = addresses.find((a) => isRefusedAddress(a.address))
    if (refused) {
      throw new WebhookAddressError(
        `The host ${host} resolves to ${refused.address}, a private, loopback or link-local address`,
      )
    }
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
  /** `WEBHOOK_TIMEOUT_MS` unless lowered in tests. */
  timeoutMs?: number | undefined
}

/** Sends one request. Never throws: a failure is an answer with `status: null`. */
export async function sendWebhook(
  req: WebhookRequest,
  options: SendOptions,
): Promise<WebhookResponse> {
  const url = new URL(req.url)
  if (url.protocol !== 'https:') return { status: null, error: 'Not an https URL' }
  const deadline = AbortSignal.timeout(options.timeoutMs ?? WEBHOOK_TIMEOUT_MS)
  let target: ResolvedAddress
  try {
    target = await resolveWebhookAddress(url, options)
  } catch (error) {
    return { status: null, error: (error as Error).message }
  }
  if (deadline.aborted) return { status: null, error: 'Timed out' }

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
