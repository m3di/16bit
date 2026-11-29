import { describe, expect, it } from 'vitest'
import { API_ERROR_CODES } from './api.ts'
import {
  acceptInviteSchema,
  createInviteSchema,
  EXTERNAL_LOGIN_MAX_LENGTH,
  externalLoginSchema,
  inviteSchema,
} from './auth.ts'

// External logins and invites bound to them (D72, #213). The database's checks in migration
// 0018 are tested against the same cases in apps/api (db/external-login.test.ts).

describe('externalLoginSchema', () => {
  it.each([
    ['a plain name', 'ada'],
    ['an email', 'ada@corp.example'],
    ['a directory name', 'CORP\\ada'],
    ['inner spaces', 'Ada Lovelace'],
    [`${String(EXTERNAL_LOGIN_MAX_LENGTH)} code points`, '😀'.repeat(EXTERNAL_LOGIN_MAX_LENGTH)],
  ])('accepts %s', (_, login) => {
    expect(externalLoginSchema.parse(login)).toBe(login)
  })

  it.each([
    ['empty', ''],
    ['257 characters', 'a'.repeat(EXTERNAL_LOGIN_MAX_LENGTH + 1)],
    ['a leading space', ' ada'],
    ['a trailing no-break space', 'ada\u00a0'],
    ['a tab inside', 'a\tda'],
    ['a C1 control', 'a\u0085da'],
    ['a lone surrogate', 'a\ud800'],
  ])('refuses %s', (_, login) => {
    expect(externalLoginSchema.safeParse(login).success).toBe(false)
  })

  it('compares exactly: it neither trims nor folds case', () => {
    expect(externalLoginSchema.parse('Ada')).toBe('Ada')
  })
})

describe('invites by external login', () => {
  it('takes an optional login on create and always lists it', () => {
    expect(createInviteSchema.parse({ workspaceRole: 'member' })).toEqual({
      workspaceRole: 'member',
      expiresInDays: 7,
    })
    expect(createInviteSchema.parse({ workspaceRole: 'member', externalLogin: 'ada' })).toEqual({
      workspaceRole: 'member',
      expiresInDays: 7,
      externalLogin: 'ada',
    })
    expect(
      createInviteSchema.safeParse({ workspaceRole: 'member', externalLogin: '' }).success,
    ).toBe(false)
    const invite = {
      workspaceId: 'w',
      id: 'i',
      workspaceRole: 'member',
      createdBy: 'p',
      createdAt: '2026-11-29T10:00:00.000Z',
      expiresAt: '2026-12-06T10:00:00.000Z',
    }
    expect(inviteSchema.safeParse(invite).success).toBe(false)
    expect(inviteSchema.parse({ ...invite, externalLogin: null }).externalLogin).toBeNull()
  })

  it('accepts the password-less form with or without an email, never with a login', () => {
    expect(acceptInviteSchema.parse({ name: 'Ada' })).toEqual({ name: 'Ada' })
    expect(acceptInviteSchema.parse({ name: 'Ada', email: 'Ada@Corp.example' })).toEqual({
      name: 'Ada',
      email: 'ada@corp.example',
    })
    // The login comes from the gateway's header only.
    expect(acceptInviteSchema.safeParse({ name: 'Ada', externalLogin: 'ada' }).success).toBe(false)
    expect(acceptInviteSchema.safeParse({ name: 'Ada', password: 'x'.repeat(12) }).success).toBe(
      false,
    )
  })

  it('has login_taken', () => {
    expect(API_ERROR_CODES).toContain('login_taken')
  })
})
