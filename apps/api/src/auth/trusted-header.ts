import { BlockList, isIP } from 'node:net'
import type { FastifyRequest } from 'fastify'

// Sign-in behind a login gateway (D72, #213). Off unless the operator sets both
// `TRUSTED_HEADER` (the header the gateway puts the login in) and `TRUSTED_PROXIES` (the
// gateway's addresses or CIDRs). The peer is always the TCP socket's address, never a forwarded
// header, so a client can't claim to be the proxy. From any other peer the header is ignored, and
// logged once per address. `/mcp` never reads it (D87).
//
// The gateway must set the header itself and drop any copy the client sent: 16bit can only check
// that the request came from the gateway, not what the gateway let through.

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
  /** The raw header value. The auth hook checks it with `externalLoginSchema`. */
  login: string
  /** The raw email header, when configured and sent. */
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
    const family = isIP(address)
    if (family === 0 || extra !== undefined) {
      throw new Error(`TRUSTED_PROXIES: not an address or CIDR: ${entry}`)
    }
    const type = family === 4 ? 'ipv4' : 'ipv6'
    if (prefix === undefined) {
      list.addAddress(address, type)
      continue
    }
    const bits = /^\d{1,3}$/.test(prefix) ? Number(prefix) : NaN
    if (!(bits >= 0 && bits <= (family === 4 ? 32 : 128))) {
      throw new Error(`TRUSTED_PROXIES: bad prefix length in ${entry}`)
    }
    list.addSubnet(address, bits, type)
  }
  return list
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
  if (header === '' && proxies === '') {
    const message = email === '' ? null : 'TRUSTED_EMAIL_HEADER is set without TRUSTED_HEADER'
    return { options: null, message: message && `${message}; trusted-header sign-in is off.` }
  }
  if (header === '' || proxies === '') {
    const missing = header === '' ? 'TRUSTED_HEADER' : 'TRUSTED_PROXIES'
    return { options: null, message: `${missing} is not set; trusted-header sign-in is off.` }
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

/** True if the socket's peer is in the allowlist. IPv4-mapped IPv6 peers match IPv4 entries. */
export function isTrustedPeer(address: string | undefined, proxies: BlockList): boolean {
  if (!address) return false
  const family = isIP(address)
  if (family === 0) return false
  return proxies.check(address, family === 4 ? 'ipv4' : 'ipv6')
}

const single = (value: string | string[] | undefined) =>
  Array.isArray(value) ? value.join(', ') : value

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
      ;(options.warn ?? console.warn)(
        `api: ignored ${options.header} from ${key}, which is not in TRUSTED_PROXIES`,
      )
    }
    return null
  }
  const email = options.emailHeader ? single(request.headers[options.emailHeader]) : undefined
  return { login, email }
}
