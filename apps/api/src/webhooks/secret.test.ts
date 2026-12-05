import { createHmac, randomBytes } from 'node:crypto'
import { parseWebhookSignature, webhookSecretSchema } from '@16bit/core'
import { describe, expect, it } from 'vitest'
import {
  decryptWebhookSecret,
  encryptWebhookSecret,
  newWebhookSecret,
  parseWebhookSecretKey,
  signWebhookBody,
  webhookSecretKeyFromEnv,
} from './secret.ts'

describe('WEBHOOK_SECRET_KEY', () => {
  it('reads 32 bytes as hex or base64, and refuses anything else', () => {
    const key = randomBytes(32)
    expect(parseWebhookSecretKey(key.toString('hex'))).toEqual(key)
    expect(parseWebhookSecretKey(key.toString('base64'))).toEqual(key)
    expect(parseWebhookSecretKey(` ${key.toString('base64url')}\n`)).toEqual(key)
    for (const bad of [
      'short',
      randomBytes(16).toString('hex'),
      randomBytes(48).toString('base64'),
    ])
      expect(() => parseWebhookSecretKey(bad)).toThrow('WEBHOOK_SECRET_KEY')
    expect(webhookSecretKeyFromEnv({})).toBeNull()
    expect(webhookSecretKeyFromEnv({ WEBHOOK_SECRET_KEY: '' })).toBeNull()
  })
})

describe('secrets', () => {
  it('are whsec_ and 32 random bytes, and encrypt to the size the table expects', () => {
    const key = randomBytes(32)
    const secret = newWebhookSecret()
    expect(webhookSecretSchema.parse(secret)).toBe(secret)
    const packed = encryptWebhookSecret(key, 'w1', 'h1', secret)
    expect(packed.length).toBe(77)
    expect(decryptWebhookSecret(key, 'w1', 'h1', packed)).toBe(secret)
    expect(() => decryptWebhookSecret(randomBytes(32), 'w1', 'h1', packed)).toThrow()
    expect(() => decryptWebhookSecret(key, 'w2', 'h1', packed)).toThrow()
    const tampered = Buffer.from(packed)
    tampered[20] = (tampered[20] ?? 0) ^ 1
    expect(() => decryptWebhookSecret(key, 'w1', 'h1', tampered)).toThrow()
  })

  it('sign <t>.<body>, newest secret first, as receivers check it', () => {
    const [a, b] = [newWebhookSecret(), newWebhookSecret()]
    const header = signWebhookBody([a, b], 1_700_000_000, '{"x":1}')
    const parsed = parseWebhookSignature(header)
    const expected = (s: string) =>
      createHmac('sha256', s).update('1700000000.{"x":1}').digest('hex')
    expect(parsed).toEqual({ timestamp: 1_700_000_000, signatures: [expected(a), expected(b)] })
  })
})
