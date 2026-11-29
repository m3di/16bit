// The gitignored `.env.build-hub` (D91): one agent key per role on the team's Build hub, written by
// `pnpm build-hub:keys` and read by `build-hub-headers.ts`. Plain `NAME=value` lines.

export const BUILD_HUB_ENV_FILE = '.env.build-hub'

export const BUILD_HUB_ROLES = [
  'lead',
  'backend',
  'frontend',
  'design-system',
  'infra',
  'qa',
  'reviewer',
] as const

/** `design-system` is `BUILD_HUB_KEY_DESIGN_SYSTEM`. */
export const keyVariable = (role: string): string =>
  `BUILD_HUB_KEY_${role.toUpperCase().replaceAll('-', '_')}`

/** What an agent key looks like (`16b_` and 43 base64url characters); anything else is refused. */
export const AGENT_SECRET = /^16b_[A-Za-z0-9_-]{43}$/

/** The `NAME=value` pairs of an env file. Comments and blank lines are skipped. */
export function parseEnvFile(text: string): Map<string, string> {
  const values = new Map<string, string>()
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    const at = line.indexOf('=')
    if (at <= 0) continue
    values.set(line.slice(0, at).trim(), line.slice(at + 1).trim())
  }
  return values
}

/** The file with `secrets` (by role) set, every other line kept as it was. */
export function mergeKeys(existing: string, secrets: Readonly<Record<string, string>>): string {
  const pending = new Map(Object.entries(secrets).map(([role, s]) => [keyVariable(role), s]))
  const lines = existing === '' ? [] : existing.replace(/\n$/, '').split('\n')
  const out = lines.map((line) => {
    const name = line.slice(0, Math.max(0, line.indexOf('='))).trim()
    const secret = pending.get(name)
    if (secret === undefined) return line
    pending.delete(name)
    return `${name}=${secret}`
  })
  if (out.length === 0) {
    out.push(
      '# Agent keys for the Build hub, one per role (D91). Written by `pnpm build-hub:keys`.',
    )
    out.push('# Never commit this file; rotate with `pnpm build-hub:keys [role ...]`.')
  }
  for (const [name, secret] of pending) out.push(`${name}=${secret}`)
  return `${out.join('\n')}\n`
}
