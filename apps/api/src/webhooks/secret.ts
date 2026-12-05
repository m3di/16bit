import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto'
import { formatWebhookSignature, webhookSignedPayload } from '@16bit/core'

// Webhook signing secrets (D109). A secret is `whsec_` and 32 random bytes in base64url, shown
// once. It is stored as AES-256-GCM under the operator's `WEBHOOK_SECRET_KEY`, packed as
// IV (12 bytes), ciphertext, tag (16 bytes). The webhook's workspace and ID are the additional
// data, so a ciphertext copied onto another webhook's row doesn't decrypt there.

const IV_BYTES = 12
const TAG_BYTES = 16

/** `WEBHOOK_SECRET_KEY` as 32 bytes: 64 hex characters, or base64 of 32 bytes. */
export function parseWebhookSecretKey(raw: string): Buffer {
  const value = raw.trim()
  const key = /^[0-9a-fA-F]{64}$/.test(value)
    ? Buffer.from(value, 'hex')
    : /^[A-Za-z0-9+/_-]{43}=?$/.test(value)
      ? Buffer.from(value, 'base64')
      : null
  if (key?.length !== 32) {
    throw new Error(
      'WEBHOOK_SECRET_KEY must be 32 bytes, as 64 hex characters or base64 ' +
        '(for example `openssl rand -base64 32`)',
    )
  }
  return key
}

/**
 * The key from the environment, or null when `WEBHOOK_SECRET_KEY` is unset or empty. Throws on
 * a malformed one, so the server stops instead of storing secrets it can't read back.
 */
export function webhookSecretKeyFromEnv(env: NodeJS.ProcessEnv): Buffer | null {
  const raw = env['WEBHOOK_SECRET_KEY']
  return raw ? parseWebhookSecretKey(raw) : null
}

/** A new signing secret, as shown once. */
export const newWebhookSecret = (): string => `whsec_${randomBytes(32).toString('base64url')}`

const aad = (workspaceId: string, webhookId: string) =>
  Buffer.from(`16bit.webhook:${workspaceId}:${webhookId}`)

export function encryptWebhookSecret(
  key: Buffer,
  workspaceId: string,
  webhookId: string,
  secret: string,
): Buffer {
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(aad(workspaceId, webhookId))
  const body = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()])
  return Buffer.concat([iv, body, cipher.getAuthTag()])
}

/** The secret, or throws when the key or the webhook is not the one it was encrypted with. */
export function decryptWebhookSecret(
  key: Buffer,
  workspaceId: string,
  webhookId: string,
  packed: Buffer,
): string {
  if (packed.length <= IV_BYTES + TAG_BYTES) throw new Error('webhook secret: too short')
  const iv = packed.subarray(0, IV_BYTES)
  const tag = packed.subarray(packed.length - TAG_BYTES)
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAAD(aad(workspaceId, webhookId))
  decipher.setAuthTag(tag)
  const body = packed.subarray(IV_BYTES, packed.length - TAG_BYTES)
  return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8')
}

/** Hex HMAC-SHA256 of `<t>.<body>` with the secret's full text as the key. */
export const webhookHmac = (secret: string, timestamp: number, body: string): string =>
  createHmac('sha256', secret).update(webhookSignedPayload(timestamp, body)).digest('hex')

/** The `16bit-Signature` value: the current secret's `v1`, then the previous one's if any. */
export function signWebhookBody(
  secrets: readonly string[],
  timestamp: number,
  body: string,
): string {
  return formatWebhookSignature(
    timestamp,
    secrets.map((s) => webhookHmac(s, timestamp, body)),
  )
}
