import { BlockList, isIP } from 'node:net'
import type { FastifyRequest } from 'fastify'

// Sign-in behind a login gateway (D72, #213). Off unless the operator sets both
// `TRUSTED_HEADER` (the header the gateway puts the login in) and `TRUSTED_PROXIES` (the
// gateway's addresses or CIDRs). The peer is always the TCP socket's address, never a forwarded
// header, so a client can't claim to be the proxy. From any other peer the header is ignored, and
// logged once per address. `/mcp` never reads it (D87).
//
// The gateway must set the header itself and drop any copy the client sent: 16bit can only check
// that the request came from the gateway, not what the gateway let through. It must also pass
// `Host` through unchanged, since the CSRF and feed `Origin` checks compare against the `Host`
// header (never `X-Forwarded-Host`).
//
// The same `TRUSTED_PROXIES` is Fastify's `trustProxy` (D107, `trustedProxiesFromEnv`), so
// `request.ip` is the client's behind the load balancer. The login header still never depends
// on `X-Forwarded-For`: only the socket's peer decides whether it is believed.

export interface TrustedHeaderOptions {
  /** Lowercased header name, for example `x-forwarded-user`. */
  header: string
  /** Lowercased header with the person's email, used when an account is created (optional). */
  emailHeader?: string | undefined
  /** Peers whose header is believed. */
  proxies: BlockList
  /** Called once per untrusted address that sent the header. Defaults to `console.warn`. */
  warn?: (message: string) => void
}

/** What a trusted proxy said about the caller. */
export interface GatewayIdentity {
  /** The header value, read as UTF-8. The auth hook checks it with `externalLoginSchema`. */
  login: string
  /** The email header read as UTF-8, when configured and sent. */
  email: string | undefined
}

/** Header names the API already reads for something else, so they can't carry the login. */
const RESERVED = new Set([
  'authorization',
  'cookie',
  'host',
  'origin',
  'sec-fetch-site',
  'content-type',
  'content-length',
  'x-forwarded-for',
])
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/

/** At most this many addresses are remembered for "logged once"; then no more are logged. */
const MAX_WARNED = 1024

function headerName(raw: string, setting: string): string {
  const name = raw.trim().toLowerCase()
  if (!TOKEN.test(name)) throw new Error(`${setting} is not a header name: ${JSON.stringify(raw)}`)
  if (RESERVED.has(name)) throw new Error(`${setting} can't be ${name}`)
  return name
}

/** `TRUSTED_PROXIES`: comma-separated IPv4 or IPv6 addresses and CIDRs. Throws on a bad entry. */
export function parseProxies(raw: string): BlockList {
  const list = new BlockList()
  const entries = raw
    .split(',')
    .map((e) => e.trim())
    .filter((e) => e !== '')
  if (entries.length === 0) throw new Error('TRUSTED_PROXIES lists no address')
  for (const entry of entries) {
    const [address = '', prefix, extra] = entry.split('/')
    // A zone (`fe80::1%eth0`) names an interface, not addresses a peer can come from.
    if (address.includes('%')) {
      throw new Error(`TRUSTED_PROXIES: zone IDs are not supported: ${entry}`)
    }
    const family = isIP(address)
    if (family === 0 || extra !== undefined) {
      throw new Error(`TRUSTED_PROXIES: not an address or CIDR: ${entry}`)
    }
    const type = family === 4 ? 'ipv4' : 'ipv6'
    if (prefix === undefined) {
      list.addAddress(address, type)
      continue
    }
    const width = family === 4 ? 32 : 128
    const bits = /^\d{1,3}$/.test(prefix) ? Number(prefix) : NaN
    if (!(bits >= 0 && bits <= width)) {
      throw new Error(`TRUSTED_PROXIES: bad prefix length in ${entry}`)
    }
    // `0.0.0.0/0` or `::/0` would make every client the gateway, so anyone could sign in as
    // anyone by sending the header.
    if (bits === 0) throw new Error(`TRUSTED_PROXIES: ${entry} would trust every address`)
    // IPv4 peers also match IPv6 entries as `::ffff:a.b.c.d`, so a range holding all of
    // `::ffff:0:0/96` (`::/1`, `::ffff:0:0/95`, ...) trusts every IPv4 client just as `/0` does.
    const shift = BigInt(width - bits)
    if (family === 6 && bits <= 96 && toBigInt(address, 6) >> shift === IPV4_MAPPED >> shift) {
      throw new Error(`TRUSTED_PROXIES: ${entry} would trust every IPv4 address`)
    }
    // `10.0.0.5/8` is most likely a typo for one address; as a subnet it would widen trust.
    const hostBits = (1n << BigInt(width - bits)) - 1n
    if ((toBigInt(address, family) & hostBits) !== 0n) {
      throw new Error(`TRUSTED_PROXIES: ${entry} has host bits set; write the network address`)
    }
    list.addSubnet(address, bits, type)
  }
  return list
}

/** `::ffff:0:0`, where IPv4-mapped IPv6 addresses start. */
const IPV4_MAPPED = 0xffffn << 32n

/** An address as a number, for the host-bits check. `address` is already known to be valid. */
function toBigInt(address: string, family: number): bigint {
  if (family === 4) {
    return address.split('.').reduce((n, octet) => (n << 8n) | BigInt(Number(octet)), 0n)
  }
  let text = address
  // A trailing dotted quad (`::ffff:10.0.0.1`) is the last two groups.
  const quad = /(\d+\.\d+\.\d+\.\d+)$/.exec(text)?.[1]
  if (quad) {
    const v4 = toBigInt(quad, 4)
    text = `${text.slice(0, -quad.length)}${(v4 >> 16n).toString(16)}:${(v4 & 0xffffn).toString(16)}`
  }
  const [head = '', tail] = text.split('::')
  const groups = (part: string) => (part === '' ? [] : part.split(':'))
  const left = groups(head)
  const right = tail === undefined ? [] : groups(tail)
  const all = [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right]
  return all.reduce((n, group) => (n << 16n) | BigInt(parseInt(group, 16)), 0n)
}

/**
 * The settings from the environment. `options` is null when the feature is off; `message` says
 * why it is off when only part of it is set, or what is on. Throws on a malformed setting, so the
 * server refuses to start rather than run without the operator's gateway.
 */
export function trustedHeaderFromEnv(env: NodeJS.ProcessEnv): {
  options: TrustedHeaderOptions | null
  message: string | null
} {
  const header = env['TRUSTED_HEADER']?.trim() ?? ''
  const proxies = env['TRUSTED_PROXIES']?.trim() ?? ''
  const email = env['TRUSTED_EMAIL_HEADER']?.trim() ?? ''
  // TRUSTED_PROXIES alone is a load balancer without a gateway (D107): nothing to warn about.
  if (header === '') {
    const message = email === '' ? null : 'TRUSTED_EMAIL_HEADER is set without TRUSTED_HEADER'
    return { options: null, message: message && `${message}; trusted-header sign-in is off.` }
  }
  if (proxies === '') {
    return {
      options: null,
      message: 'TRUSTED_PROXIES is not set; trusted-header sign-in is off.',
    }
  }
  const options: TrustedHeaderOptions = {
    header: headerName(header, 'TRUSTED_HEADER'),
    emailHeader: email === '' ? undefined : headerName(email, 'TRUSTED_EMAIL_HEADER'),
    proxies: parseProxies(proxies),
  }
  if (options.emailHeader === options.header) {
    throw new Error('TRUSTED_EMAIL_HEADER must differ from TRUSTED_HEADER')
  }
  return {
    options,
    message: `trusted-header sign-in is on: ${options.header} from ${proxies}.`,
  }
}

/**
 * `TRUSTED_PROXIES` on its own (D107): the load balancers and gateways whose `X-Forwarded-*`
 * headers Fastify believes (`trustProxy`), so `request.ip` is the client's. Null when unset or
 * empty. It needs no `TRUSTED_HEADER`: a load balancer without a login gateway lists itself here
 * too. Throws on a malformed entry, as `parseProxies`.
 */
export function trustedProxiesFromEnv(env: NodeJS.ProcessEnv): BlockList | null {
  const raw = env['TRUSTED_PROXIES']?.trim() ?? ''
  return raw === '' ? null : parseProxies(raw)
}

/** True if the socket's peer is in the allowlist. IPv4-mapped IPv6 peers match IPv4 entries. */
export function isTrustedPeer(address: string | undefined, proxies: BlockList): boolean {
  if (!address) return false
  const family = isIP(address)
  if (family === 0) return false
  return proxies.check(address, family === 4 ? 'ipv4' : 'ipv6')
}

/**
 * A header value as the gateway meant it. Node reads header bytes as Latin-1, one character per
 * byte, but gateways send UTF-8, so `José` would arrive as `JosÃ©` and never match. Re-reads
 * the bytes as UTF-8. Bytes that aren't UTF-8 become U+FFFD, which the auth hook refuses.
 */
const single = (value: string | string[] | undefined) => {
  const text = Array.isArray(value) ? value.join(', ') : value
  return text === undefined ? undefined : Buffer.from(text, 'latin1').toString('utf8')
}

/** Set by `single` where the header's bytes were not UTF-8. */
export const hasReplacement = (text: string | undefined) => text?.includes('\ufffd') === true

/**
 * Reads the gateway's identity from a request, or null: the feature is off, the header is absent
 * or empty, or the peer is not a trusted proxy (then the header is ignored and the address logged
 * once). Never looks at `X-Forwarded-For` or `request.ip`.
 */
export function gatewayIdentity(
  request: FastifyRequest,
  options: TrustedHeaderOptions,
  warned: Set<string>,
): GatewayIdentity | null {
  const login = single(request.headers[options.header])
  if (login === undefined || login === '') return null
  const peer = request.socket.remoteAddress
  if (!isTrustedPeer(peer, options.proxies)) {
    const key = peer ?? '(unknown)'
    if (!warned.has(key) && warned.size < MAX_WARNED) {
      warned.add(key)
      const warn = options.warn ?? console.warn
      warn(`api: ignored ${options.header} from ${key}, which is not in TRUSTED_PROXIES`)
      if (warned.size === MAX_WARNED) {
        warn(`api: ${String(MAX_WARNED)} untrusted peers logged; further ones are not logged`)
      }
    }
    return null
  }
  const email = options.emailHeader ? single(request.headers[options.emailHeader]) : undefined
  return { login, email }
}
