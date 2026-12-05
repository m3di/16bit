import { acceptedInviteSchema, createdInviteSchema, invitePageSchema, meSchema } from '@16bit/core'
import type { FastifyInstance } from 'fastify'
import { sql, type Kysely } from 'kysely'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { request as httpRequest } from 'node:http'
import WebSocket from 'ws'
import { buildApp, type AppOptions } from '../app.ts'
import { createDb, migrateToLatest, type Database } from '../db/database.ts'
import { createTestDatabase } from '../db/test-database.ts'
import { hashAgentSecret, newAgentSecret } from './agent-key.ts'
import { hashPassword } from './password.ts'
import { createSession, DEFAULT_SESSION_POLICY, SESSION_COOKIE } from './session.ts'
import {
  isTrustedPeer,
  parseProxies,
  trustedHeaderFromEnv,
  trustedProxiesFromEnv,
  type TrustedHeaderOptions,
} from './trusted-header.ts'

// Trusted-header sign-in behind a login gateway (#213, D72), against a real Postgres. `inject`
// connects from 127.0.0.1 unless `remoteAddress` says otherwise; the allowlist decides which of
// those is the gateway.

const PASSWORD = 'correct horse battery'
const HEADER = 'x-forwarded-user'

let db: Kysely<Database>
let appDb: Kysely<Database>
let drop: () => Promise<void>
let appUrl: string
let app: FastifyInstance
let warnings: string[]

const trusted = (proxies = '127.0.0.1', extra: Partial<TrustedHeaderOptions> = {}) => ({
  header: HEADER,
  proxies: parseProxies(proxies),
  warn: (message: string) => warnings.push(message),
  ...extra,
})

const build = (options: Partial<AppOptions> = {}) =>
  buildApp({ db: appDb, trustedHeader: trusted(), ...options })

beforeEach(async () => {
  warnings = []
  const test = await createTestDatabase()
  drop = test.drop
  appUrl = test.appUrl
  db = createDb(test.url)
  appDb = createDb(test.appUrl)
  await migrateToLatest(db)
  await seed()
  app = build()
})

afterEach(async () => {
  await app.close()
  await appDb.destroy()
  await db.destroy()
  await drop()
})

/**
 * w1: alice owner (a password and the login `alice`), gina member (login `gina`, no password).
 * w2: alice owner. nomad has the login `nomad`, no password and no workspace. carol has a
 * password only, and no workspace.
 */
async function seed(): Promise<void> {
  const hash = await hashPassword(PASSWORD)
  await db
    .insertInto('workspace')
    .values([
      { id: 'w1', name: 'Alpha' },
      { id: 'w2', name: 'Beta' },
    ])
    .execute()
  await db
    .insertInto('account')
    .values(
      (
        [
          ['alice', hash, 'alice'],
          ['gina', null, 'gina'],
          ['nomad', null, 'nomad'],
          ['carol', hash, null],
        ] as const
      ).map(([id, password_hash, external_login]) => ({
        id,
        email: `${id}@example.com`,
        password_hash,
        name: id.charAt(0).toUpperCase() + id.slice(1),
        external_login,
      })),
    )
    .execute()
  const person = (workspace_id: string, id: string, role: 'owner' | 'member') => ({
    workspace_id,
    id: `p-${id}`,
    kind: 'user' as const,
    name: id,
    workspace_role: role,
    account_id: id,
  })
  await db
    .insertInto('principal')
    .values([person('w1', 'alice', 'owner'), person('w1', 'gina', 'member')])
    .execute()
  await db
    .insertInto('principal')
    .values(person('w2', 'alice', 'owner'))
    .execute()
}

const as = (login: string, extra: Record<string, string> = {}) => ({ [HEADER]: login, ...extra })
const sameOrigin = { 'sec-fetch-site': 'same-origin' }

const me = (headers: Record<string, string>, remoteAddress?: string) =>
  app.inject({ url: '/v1/me', headers, ...(remoteAddress && { remoteAddress }) })

const accounts = async () =>
  (await db.selectFrom('account').select('id').orderBy('id').execute()).map((a) => a.id)

/** An invite to `workspaceId` made by alice through the gateway. */
async function invite(externalLogin?: string, workspaceId = 'w1'): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: `/v1/workspaces/${workspaceId}/invites`,
    headers: as('alice', sameOrigin),
    payload: { workspaceRole: 'member', ...(externalLogin && { externalLogin }) },
  })
  expect(res.statusCode, res.body).toBe(201)
  return createdInviteSchema.parse(res.json()).token
}

const accept = (token: string, payload: object, headers: Record<string, string> = {}) =>
  app.inject({ method: 'POST', url: `/v1/auth/invites/${token}`, payload, headers })

describe('settings', () => {
  it('is off unless both settings are set, and says why when only one is', () => {
    expect(trustedHeaderFromEnv({})).toEqual({ options: null, message: null })
    expect(trustedHeaderFromEnv({ TRUSTED_HEADER: 'X-Forwarded-User' })).toEqual({
      options: null,
      message: 'TRUSTED_PROXIES is not set; trusted-header sign-in is off.',
    })
    // TRUSTED_PROXIES alone is a load balancer without a gateway (D107): off, and no warning.
    expect(trustedHeaderFromEnv({ TRUSTED_PROXIES: '10.0.0.1' })).toEqual({
      options: null,
      message: null,
    })
    expect(
      trustedHeaderFromEnv({ TRUSTED_PROXIES: '10.0.0.1', TRUSTED_EMAIL_HEADER: 'x-email' }),
    ).toEqual({
      options: null,
      message: 'TRUSTED_EMAIL_HEADER is set without TRUSTED_HEADER; trusted-header sign-in is off.',
    })
    expect(trustedHeaderFromEnv({ TRUSTED_EMAIL_HEADER: 'x-email' }).message).toContain('off')
    const on = trustedHeaderFromEnv({
      TRUSTED_HEADER: 'X-Forwarded-User',
      TRUSTED_PROXIES: '10.0.0.1, 10.1.0.0/16,fd00::/8',
      TRUSTED_EMAIL_HEADER: 'X-Forwarded-Email',
    })
    expect(on.options).toMatchObject({
      header: 'x-forwarded-user',
      emailHeader: 'x-forwarded-email',
    })
    expect(on.message).toContain('on')
  })

  it.each([
    [{ TRUSTED_HEADER: 'x user', TRUSTED_PROXIES: '10.0.0.1' }, 'not a header name'],
    [{ TRUSTED_HEADER: 'Authorization', TRUSTED_PROXIES: '10.0.0.1' }, "can't be authorization"],
    [{ TRUSTED_HEADER: 'cookie', TRUSTED_PROXIES: '10.0.0.1' }, "can't be cookie"],
    [{ TRUSTED_HEADER: 'x-u', TRUSTED_PROXIES: 'gateway.local' }, 'not an address'],
    [{ TRUSTED_HEADER: 'x-u', TRUSTED_PROXIES: '10.0.0.0/33' }, 'bad prefix'],
    [{ TRUSTED_HEADER: 'x-u', TRUSTED_PROXIES: '10.0.0.0/8/1' }, 'not an address'],
    [{ TRUSTED_HEADER: 'x-u', TRUSTED_PROXIES: ' , ' }, 'no address'],
    [{ TRUSTED_HEADER: 'x-u', TRUSTED_PROXIES: '0.0.0.0/0' }, 'would trust every address'],
    [{ TRUSTED_HEADER: 'x-u', TRUSTED_PROXIES: '10.0.0.1,::/0' }, 'would trust every address'],
    [{ TRUSTED_HEADER: 'x-u', TRUSTED_PROXIES: '::ffff:0:0/96' }, 'every IPv4 address'],
    [{ TRUSTED_HEADER: 'x-u', TRUSTED_PROXIES: '::/1' }, 'every IPv4 address'],
    [{ TRUSTED_HEADER: 'x-u', TRUSTED_PROXIES: '::ffff:0:0/95' }, 'every IPv4 address'],
    [{ TRUSTED_HEADER: 'x-u', TRUSTED_PROXIES: '::/8' }, 'every IPv4 address'],
    [{ TRUSTED_HEADER: 'x-u', TRUSTED_PROXIES: 'fe80::%eth0/64' }, 'TRUSTED_PROXIES: zone IDs'],
    [{ TRUSTED_HEADER: 'x-u', TRUSTED_PROXIES: 'fe80::1%eth0' }, 'TRUSTED_PROXIES: zone IDs'],
    [{ TRUSTED_HEADER: 'x-u', TRUSTED_PROXIES: '10.0.0.5/8' }, 'host bits set'],
    [{ TRUSTED_HEADER: 'x-u', TRUSTED_PROXIES: 'fd00::1/8' }, 'host bits set'],
    [{ TRUSTED_HEADER: 'x-u', TRUSTED_PROXIES: '::ffff:10.0.0.1/120' }, 'host bits set'],
    [
      { TRUSTED_HEADER: 'x-u', TRUSTED_PROXIES: '10.0.0.1', TRUSTED_EMAIL_HEADER: 'X-U' },
      'must differ',
    ],
  ])('refuses to start with %o', (env, message) => {
    expect(() => trustedHeaderFromEnv(env)).toThrow(message)
  })

  it('takes network addresses unless they cover every address or every IPv4 address', () => {
    for (const list of [
      '10.0.0.0/8',
      '10.0.0.5/32',
      'fd00::/8',
      '8000::/1',
      '::ffff:10.0.0.0/104',
      // Half of IPv4: wide, but not every client.
      '::ffff:0:0/97',
      '::1/128',
    ]) {
      expect(() => parseProxies(list), list).not.toThrow()
    }
    expect(isTrustedPeer('10.9.9.9', parseProxies('::ffff:10.0.0.0/104'))).toBe(true)
  })

  it('reads TRUSTED_PROXIES on its own for trustProxy (D107), with the same checks', () => {
    expect(trustedProxiesFromEnv({})).toBeNull()
    expect(trustedProxiesFromEnv({ TRUSTED_PROXIES: '  ' })).toBeNull()
    const list = trustedProxiesFromEnv({ TRUSTED_PROXIES: '10.0.0.0/8, fd00::1' })
    expect(list && isTrustedPeer('10.1.2.3', list)).toBe(true)
    expect(list && isTrustedPeer('fd00::1', list)).toBe(true)
    expect(list && isTrustedPeer('192.0.2.1', list)).toBe(false)
    expect(() => trustedProxiesFromEnv({ TRUSTED_PROXIES: '0.0.0.0/0' })).toThrow(
      'would trust every address',
    )
    expect(() => trustedProxiesFromEnv({ TRUSTED_PROXIES: 'lb.local' })).toThrow('not an address')
  })

  it('matches peers by the allowlist, IPv4-mapped IPv6 included', () => {
    const list = parseProxies('10.0.0.0/8,192.168.1.5,fd00::/8')
    expect(isTrustedPeer('10.2.3.4', list)).toBe(true)
    expect(isTrustedPeer('::ffff:10.2.3.4', list)).toBe(true)
    expect(isTrustedPeer('192.168.1.5', list)).toBe(true)
    expect(isTrustedPeer('192.168.1.6', list)).toBe(false)
    expect(isTrustedPeer('fd12::1', list)).toBe(true)
    expect(isTrustedPeer('127.0.0.1', list)).toBe(false)
    expect(isTrustedPeer(undefined, list)).toBe(false)
    expect(isTrustedPeer('not an ip', list)).toBe(false)
  })
})

describe('signing in by the header', () => {
  it('is off by default: the header signs nobody in, even from loopback', async () => {
    await app.close()
    app = buildApp({ db: appDb })
    expect((await me(as('gina'))).statusCode).toBe(401)
  })

  it('signs a trusted peer in as the account with that login, with no cookie', async () => {
    const res = await me(as('gina'))
    expect(res.statusCode, res.body).toBe(200)
    expect(res.headers['set-cookie']).toBeUndefined()
    expect(meSchema.parse(res.json())).toMatchObject({
      kind: 'person',
      account: { id: 'gina', email: 'gina@example.com' },
      memberships: [{ workspace: { id: 'w1' }, workspaceRole: 'member' }],
    })
    const members = await app.inject({ url: '/v1/workspaces/w1/members', headers: as('gina') })
    expect(members.statusCode).toBe(200)
  })

  it('compares the login exactly', async () => {
    expect((await me(as('Gina'))).statusCode).toBe(401)
    expect((await me(as('gina '))).statusCode).toBe(401)
  })

  it('is 401 for an unknown login and never creates an account', async () => {
    const before = await accounts()
    const res = await me(as('stranger'))
    expect(res.statusCode).toBe(401)
    expect(res.json()).toMatchObject({ error: 'unauthorized' })
    const ws = await app.inject({ url: '/v1/workspaces/w1/members', headers: as('stranger') })
    expect(ws.statusCode).toBe(401)
    expect(await accounts()).toEqual(before)
  })

  it('is 401 for a login 16bit refuses (control characters)', async () => {
    expect((await me(as('gi\u0085na'))).statusCode).toBe(401)
  })

  it('is 404 on the workspace routes of a workspace the login is not a member of', async () => {
    const res = await app.inject({ url: '/v1/workspaces/w1/members', headers: as('nomad') })
    expect(res.statusCode).toBe(404)
    expect((await me(as('nomad'))).statusCode).toBe(200)
  })

  it('ignores the header from a peer outside the allowlist, and logs each address once', async () => {
    expect((await me(as('gina'), '10.9.9.9')).statusCode).toBe(401)
    expect((await me(as('alice'), '10.9.9.9')).statusCode).toBe(401)
    expect((await me(as('gina'), '10.9.9.8')).statusCode).toBe(401)
    expect(warnings).toEqual([
      `api: ignored ${HEADER} from 10.9.9.9, which is not in TRUSTED_PROXIES`,
      `api: ignored ${HEADER} from 10.9.9.8, which is not in TRUSTED_PROXIES`,
    ])
    // From there, the request is any other: a session cookie still works.
    const token = await createSession(db, 'alice', DEFAULT_SESSION_POLICY)
    const cookie = `${SESSION_COOKIE}=${token}`
    const res = await me(as('gina', { cookie }), '10.9.9.9')
    expect(meSchema.parse(res.json())).toMatchObject({ account: { id: 'alice' } })
  })

  it('takes the peer from the socket, never from X-Forwarded-For', async () => {
    await app.close()
    app = build({ trustedHeader: trusted('10.0.0.1') })
    const spoofed = as('gina', { 'x-forwarded-for': '10.0.0.1', forwarded: 'for=10.0.0.1' })
    expect((await me(spoofed)).statusCode).toBe(401)
    expect((await me(as('gina'), '10.0.0.1')).statusCode).toBe(200)
    expect((await me(as('gina'), '::ffff:10.0.0.1')).statusCode).toBe(200)
  })

  it('still takes the peer from the socket with trustProxy on (D107)', async () => {
    await app.close()
    // 127.0.0.1 is a load balancer whose X-Forwarded-For is believed; 10.0.0.1 is the gateway.
    app = build({
      trustedHeader: trusted('10.0.0.1'),
      trustedProxies: parseProxies('127.0.0.1,10.0.0.1'),
    })
    const spoofed = as('gina', { 'x-forwarded-for': '10.0.0.1' })
    expect((await me(spoofed, '192.0.2.1')).statusCode).toBe(401)
    expect((await me(as('gina'), '10.0.0.1')).statusCode).toBe(200)
  })

  it('reads the configured header only', async () => {
    expect((await me({ 'x-remote-user': 'gina' })).statusCode).toBe(401)
  })

  it('is 400 with an Authorization header too, and leaves agent keys alone', async () => {
    const key = await agentKey()
    const both = await me(as('gina', { authorization: `Bearer ${key}` }))
    expect(both.statusCode).toBe(400)
    expect(both.json()).toMatchObject({ error: 'invalid_request' })
    // An unknown login with a key is 400 as well: the header is never quietly dropped.
    expect((await me(as('stranger', { authorization: `Bearer ${key}` }))).statusCode).toBe(400)
    const agent = await me({ authorization: `Bearer ${key}` })
    expect(meSchema.parse(agent.json())).toMatchObject({ kind: 'agent' })
  })

  it('reads no session cookie beside the header', async () => {
    const token = await createSession(db, 'alice', DEFAULT_SESSION_POLICY)
    const res = await me(as('gina', { cookie: `${SESSION_COOKIE}=${token}` }))
    expect(meSchema.parse(res.json())).toMatchObject({ account: { id: 'gina' } })
    // And an unknown login is 401 even with a live session.
    expect((await me(as('stranger', { cookie: `${SESSION_COOKIE}=${token}` }))).statusCode).toBe(
      401,
    )
  })

  it('refuses writes from another site, as for session cookies', async () => {
    const write = (headers: Record<string, string>) =>
      app.inject({
        method: 'POST',
        url: '/v1/workspaces/w1/invites',
        headers: as('alice', headers),
        payload: { workspaceRole: 'member' },
      })
    expect((await write({ 'sec-fetch-site': 'cross-site' })).statusCode).toBe(403)
    expect((await write({ 'sec-fetch-site': 'same-site' })).statusCode).toBe(403)
    expect((await write({ origin: 'https://evil.example' })).statusCode).toBe(403)
    expect((await write({ 'sec-fetch-site': 'same-origin' })).statusCode).toBe(201)
    expect((await write({})).statusCode).toBe(201)
    // Sign-out and invite acceptance too.
    const logout = await app.inject({
      method: 'POST',
      url: '/v1/auth/logout',
      headers: as('gina', { 'sec-fetch-site': 'cross-site' }),
    })
    expect(logout.statusCode).toBe(403)
  })

  it('signs out to nothing: the gateway keeps signing the requests in', async () => {
    const res = await app.inject({ method: 'POST', url: '/v1/auth/logout', headers: as('gina') })
    expect(res.statusCode).toBe(204)
    expect((await me(as('gina'))).statusCode).toBe(200)
  })
})

describe('accounts without a password', () => {
  it('get the same 401 as a wrong password at password sign-in', async () => {
    const login = (email: string, password: string) =>
      app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email, password } })
    const none = await login('gina@example.com', PASSWORD)
    const wrong = await login('alice@example.com', 'not the password')
    const unknown = await login('nobody@example.com', PASSWORD)
    expect([none.statusCode, wrong.statusCode, unknown.statusCode]).toEqual([401, 401, 401])
    expect(none.json()).toEqual(wrong.json())
    expect(none.json()).toEqual(unknown.json())
    // A password account with a login still signs in with its password.
    expect((await login('alice@example.com', PASSWORD)).statusCode).toBe(200)
  })
})

describe('rate limits behind the gateway (#338, D107)', () => {
  const login = (headers: Record<string, string>) =>
    app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { email: 'carol@example.com', password: 'wrong' },
      headers,
    })

  it('counts sign-ins the gateway signs by login, not by its shared address', async () => {
    await app.close()
    app = build({ loginPerIp: { max: 2, windowSeconds: 60 } })
    expect((await login(as('gina'))).statusCode).toBe(401)
    expect((await login(as('gina'))).statusCode).toBe(401)
    expect((await login(as('gina'))).statusCode).toBe(429)
    // Another person behind the same gateway, and a request with no login, are unaffected.
    expect((await login(as('alice'))).statusCode).toBe(401)
    expect((await login({})).statusCode).toBe(401)
    const { rows } = await sql<{ scope: string; hits: number }>`
      SELECT scope, hits FROM rate_limit_bucket WHERE scope <> 'sign_in_email'
      ORDER BY scope, hits`.execute(db)
    expect(rows).toEqual([
      { scope: 'sign_in_ip', hits: 1 },
      { scope: 'sign_in_login', hits: 1 },
      { scope: 'sign_in_login', hits: 3 },
    ])
  })

  it('counts invite acceptances by login too', async () => {
    await app.close()
    app = build({ loginPerIp: { max: 1, windowSeconds: 60 } })
    const token = 'z'.repeat(43)
    const joiner = { name: 'Joiner', email: 'joiner@example.com' }
    // An unknown token: 404 within the limit.
    expect((await accept(token, joiner, as('joiner'))).statusCode).toBe(404)
    expect((await accept(token, joiner, as('joiner'))).statusCode).toBe(429)
    expect((await accept(token, joiner, as('other'))).statusCode).toBe(404)
  })
})

describe('invites by external login', () => {
  it('binds an invite to a login, lists it, and logs it', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/workspaces/w1/invites',
      headers: as('alice'),
      payload: { workspaceRole: 'member', externalLogin: 'hank' },
    })
    expect(res.statusCode, res.body).toBe(201)
    expect(createdInviteSchema.parse(res.json()).invite.externalLogin).toBe('hank')
    await invite()
    const list = await app.inject({ url: '/v1/workspaces/w1/invites', headers: as('alice') })
    expect(invitePageSchema.parse(list.json()).items.map((i) => i.externalLogin)).toEqual([
      null,
      'hank',
    ])
    const log = await db
      .selectFrom('access_log')
      .select('detail')
      .where('action', '=', 'invite.create')
      .orderBy('seq')
      .execute()
    expect(log.map((l) => (l.detail as { externalLogin?: string }).externalLogin)).toEqual([
      'hank',
      undefined,
    ])
  })

  it('refuses a malformed login with 400', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/workspaces/w1/invites',
      headers: as('alice'),
      payload: { workspaceRole: 'member', externalLogin: ' hank' },
    })
    expect(res.statusCode).toBe(400)
  })

  it('creates a password-less account for the gateway login, with no cookie', async () => {
    const token = await invite('hank')
    const res = await accept(token, { name: 'Hank', email: 'Hank@Corp.example' }, as('hank'))
    expect(res.statusCode, res.body).toBe(201)
    expect(res.headers['set-cookie']).toBeUndefined()
    expect(acceptedInviteSchema.parse(res.json()).workspaceId).toBe('w1')
    const account = await db
      .selectFrom('account')
      .select(['email', 'password_hash', 'external_login', 'name'])
      .where('external_login', '=', 'hank')
      .executeTakeFirstOrThrow()
    expect(account).toEqual({
      email: 'hank@corp.example',
      password_hash: null,
      external_login: 'hank',
      name: 'Hank',
    })
    const after = await me(as('hank'))
    expect(meSchema.parse(after.json())).toMatchObject({
      memberships: [{ workspace: { id: 'w1' }, workspaceRole: 'member' }],
    })
  })

  it('answers an invite bound to another login as a missing one, and creates nothing', async () => {
    const token = await invite('hank')
    const before = await accounts()
    const res = await accept(token, { name: 'Ivy', email: 'ivy@corp.example' }, as('ivy'))
    expect(res.statusCode).toBe(404)
    expect(res.json()).toMatchObject({ error: 'not_found' })
    expect(await accounts()).toEqual(before)
    // The invite stays usable by hank.
    expect(
      (await accept(token, { name: 'Hank', email: 'h@corp.example' }, as('hank'))).statusCode,
    ).toBe(201)
  })

  it('makes no password-less account from an unbound invite', async () => {
    const token = await invite()
    const before = await accounts()
    const res = await accept(token, { name: 'Ivy', email: 'ivy@corp.example' }, as('ivy'))
    expect(res.statusCode).toBe(404)
    expect(await accounts()).toEqual(before)
  })

  it('refuses a bound invite to a new password account, and creates nothing', async () => {
    const token = await invite('hank')
    const before = await accounts()
    const payload = { name: 'Hank', email: 'hank@corp.example', password: 'a long new password' }
    // Not through the gateway: from a peer outside the allowlist the header is ignored.
    const res = await app.inject({
      method: 'POST',
      url: `/v1/auth/invites/${token}`,
      payload,
      headers: as('hank'),
      remoteAddress: '10.9.9.9',
    })
    expect(res.statusCode).toBe(404)
    expect(await accounts()).toEqual(before)
  })

  it('refuses a password through the gateway, and the password-less form without it', async () => {
    const token = await invite('hank')
    const payload = { name: 'Hank', email: 'hank@corp.example', password: 'a long new password' }
    const withPassword = await accept(token, payload, as('hank'))
    expect(withPassword.statusCode).toBe(400)
    const noGateway = await accept(token, { name: 'Hank', email: 'hank@corp.example' })
    expect(noGateway.statusCode).toBe(401)
  })

  it('is 409 login_taken when the login already has an account', async () => {
    const token = await invite('gina', 'w2')
    const res = await accept(token, { name: 'Gina', email: 'other@corp.example' }, as('gina'))
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ error: 'login_taken' })
    // With {} the account joins.
    expect((await accept(token, {}, as('gina'))).statusCode).toBe(201)
  })

  it('lets an existing gateway account accept its bound invite with {}', async () => {
    const token = await invite('nomad')
    const res = await accept(token, {}, as('nomad'))
    expect(res.statusCode, res.body).toBe(201)
    const members = await app.inject({ url: '/v1/workspaces/w1/members', headers: as('nomad') })
    expect(members.statusCode).toBe(200)
  })

  it('refuses an unbound invite to a gateway account with no password', async () => {
    const token = await invite()
    expect((await accept(token, {}, as('nomad'))).statusCode).toBe(404)
  })

  it('lets a signed-in password account with the bound login accept, and no other', async () => {
    const token = await invite('alice', 'w1')
    const carol = `${SESSION_COOKIE}=${await createSession(db, 'carol', DEFAULT_SESSION_POLICY)}`
    expect((await accept(token, {}, { cookie: carol })).statusCode).toBe(404)
    // alice is in w1 already: the login matched, so it gets as far as already_member.
    const alice = `${SESSION_COOKIE}=${await createSession(db, 'alice', DEFAULT_SESSION_POLICY)}`
    expect((await accept(token, {}, { cookie: alice })).json()).toMatchObject({
      error: 'already_member',
    })
  })

  it('says an email is taken only to the holder of a live invite', async () => {
    const token = await invite('hank')
    const taken = await accept(token, { name: 'Hank', email: 'carol@example.com' }, as('hank'))
    expect(taken.statusCode).toBe(409)
    expect(taken.json()).toMatchObject({ error: 'email_taken' })
    const unknown = await accept(
      'x'.repeat(43),
      { name: 'Hank', email: 'carol@example.com' },
      as('hank'),
    )
    expect(unknown.statusCode).toBe(404)
  })

  it('needs a typed email when no email header is configured', async () => {
    const token = await invite('hank')
    const res = await accept(token, { name: 'Hank' }, as('hank'))
    expect(res.statusCode).toBe(400)
  })

  describe('with TRUSTED_EMAIL_HEADER', () => {
    beforeEach(async () => {
      await app.close()
      app = build({ trustedHeader: trusted('127.0.0.1', { emailHeader: 'x-forwarded-email' }) })
    })

    it('takes the email from the gateway and refuses a typed one', async () => {
      const token = await invite('hank')
      const typed = await accept(
        token,
        { name: 'Hank', email: 'someone@corp.example' },
        as('hank', { 'x-forwarded-email': 'hank@corp.example' }),
      )
      expect(typed.statusCode).toBe(400)
      const missing = await accept(token, { name: 'Hank' }, as('hank'))
      expect(missing.statusCode).toBe(400)
      const res = await accept(
        token,
        { name: 'Hank' },
        as('hank', { 'x-forwarded-email': 'Hank@Corp.example' }),
      )
      expect(res.statusCode, res.body).toBe(201)
      const account = await db
        .selectFrom('account')
        .select('email')
        .where('external_login', '=', 'hank')
        .executeTakeFirstOrThrow()
      expect(account.email).toBe('hank@corp.example')
    })

    it('ignores the email header from a peer outside the allowlist', async () => {
      const token = await invite('hank')
      const res = await app.inject({
        method: 'POST',
        url: `/v1/auth/invites/${token}`,
        payload: { name: 'Hank' },
        headers: as('hank', { 'x-forwarded-email': 'hank@corp.example' }),
        remoteAddress: '10.9.9.9',
      })
      expect(res.statusCode).toBe(401)
    })
  })
})

describe('header bytes over a real socket', () => {
  let port: number

  beforeEach(async () => {
    await db
      .updateTable('account')
      .set({ external_login: 'Jos\u00e9' })
      .where('id', '=', 'gina')
      .execute()
    await app.close()
    app = build({ trustedHeader: trusted('127.0.0.1', { emailHeader: 'x-forwarded-email' }) })
    await app.listen({ port: 0, host: '127.0.0.1' })
    port = (app.server.address() as { port: number }).port
  })

  /**
   * GET /v1/me with headers written as these exact bytes. Node's client writes a header string
   * one byte per character, so a Latin-1 string of the bytes puts them on the wire unchanged.
   */
  const meWithBytes = (headers: Record<string, Buffer>) =>
    new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port,
          path: '/v1/me',
          headers: Object.fromEntries(
            Object.entries(headers).map(([name, bytes]) => [name, bytes.toString('latin1')]),
          ),
        },
        (res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        },
      )
      req.on('error', reject)
      req.end()
    })

  it('reads the login as UTF-8, as gateways send it', async () => {
    expect(await meWithBytes({ [HEADER]: Buffer.from('Jos\u00e9', 'utf8') })).toBe(200)
  })

  it('is 401 for bytes that are not UTF-8, in the login or the email header', async () => {
    // `José` in Latin-1: the lone 0xE9 is not UTF-8.
    expect(await meWithBytes({ [HEADER]: Buffer.from('Jos\u00e9', 'latin1') })).toBe(401)
    expect(
      await meWithBytes({
        [HEADER]: Buffer.from('Jos\u00e9', 'utf8'),
        'x-forwarded-email': Buffer.from([0x6a, 0xff, 0x40, 0x65, 0x2e, 0x78]),
      }),
    ).toBe(401)
    expect(
      await meWithBytes({
        [HEADER]: Buffer.from('Jos\u00e9', 'utf8'),
        'x-forwarded-email': Buffer.from('jos\u00e9@corp.example', 'utf8'),
      }),
    ).toBe(200)
  })
})

describe('the feed upgrade', () => {
  let port: number

  const start = async (proxies: string) => {
    await app.close()
    app = build({ trustedHeader: trusted(proxies), feed: { listenUrl: appUrl } })
    await app.listen({ port: 0, host: '127.0.0.1' })
    port = (app.server.address() as { port: number }).port
  }

  /** The HTTP status the upgrade is refused with, or 101 once it opens. */
  const upgrade = (headers: Record<string, string>) =>
    new Promise<number>((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${String(port)}/v1/workspaces/w1/feed`, {
        headers,
      })
      socket.on('open', () => {
        socket.close()
        resolve(101)
      })
      socket.on('unexpected-response', (_req, res) => {
        resolve(res.statusCode ?? 0)
      })
      socket.on('error', reject)
    })

  it('signs a trusted peer in, with the same Origin rule as a cookie', async () => {
    await start('127.0.0.1')
    const origin = `http://127.0.0.1:${String(port)}`
    expect(await upgrade(as('gina', { origin }))).toBe(101)
    expect(await upgrade(as('gina'))).toBe(403)
    expect(await upgrade(as('gina', { origin: 'https://evil.example' }))).toBe(403)
    expect(await upgrade(as('nomad', { origin }))).toBe(404)
    expect(await upgrade(as('stranger', { origin }))).toBe(401)
  })

  it('ignores the header from a peer outside the allowlist', async () => {
    await start('10.0.0.0/8')
    expect(await upgrade(as('gina', { origin: `http://127.0.0.1:${String(port)}` }))).toBe(401)
  })
})

/** An agent key with viewer access to a new hub `h` in w1. Returns the secret. */
async function agentKey(): Promise<string> {
  await db
    .insertInto('folder')
    .values({
      workspace_id: 'w1',
      id: 'h',
      hub_id: 'h',
      parent_id: null,
      name: 'H',
      color: 'blue',
      id_prefix: 'H',
    })
    .execute()
  await db
    .insertInto('principal')
    .values({ workspace_id: 'w1', id: 'bot', kind: 'agent', name: 'Bot', workspace_role: 'member' })
    .execute()
  await db
    .insertInto('hub_grant')
    .values({
      workspace_id: 'w1',
      hub_id: 'h',
      principal_id: 'bot',
      principal_kind: 'agent',
      hub_role: 'viewer',
    })
    .execute()
  const secret = newAgentSecret()
  await db
    .insertInto('agent_key')
    .values({
      workspace_id: 'w1',
      principal_id: 'bot',
      secret_hash: hashAgentSecret(secret),
      created_by: 'p-alice',
      expires_at: null,
    })
    .execute()
  return secret
}
