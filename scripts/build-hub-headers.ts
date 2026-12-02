// Claude Code's `headersHelper` for a role's Build hub server (D91):
//   "headersHelper": "node scripts/build-hub-headers.ts backend"
// Prints `{"Authorization": "Bearer <key>"}` with that role's key only, read from `.env.build-hub`
// next to this script's directory (the main checkout, where Claude Code is started). Read on
// every call, so a key rotated with `pnpm build-hub:keys` is picked up without a restart. Without
// an argument the role comes from the server's name (`build-<role>`). Node built-ins only.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  AGENT_SECRET,
  BUILD_HUB_ENV_FILE,
  BUILD_HUB_ROLES,
  keyVariable,
  parseEnvFile,
} from './build-hub-env.ts'
import { isMain } from './is-main.ts'

/** The headers for `role` from the text of `.env.build-hub`. Throws with a reason otherwise. */
export function headersFor(role: string, envText: string): { Authorization: string } {
  if (!(BUILD_HUB_ROLES as readonly string[]).includes(role)) {
    throw new Error(`unknown role "${role}"; roles are ${BUILD_HUB_ROLES.join(', ')}`)
  }
  const secret = parseEnvFile(envText).get(keyVariable(role))
  if (!secret) {
    throw new Error(`${BUILD_HUB_ENV_FILE} has no ${keyVariable(role)}; run pnpm build-hub:keys`)
  }
  if (!AGENT_SECRET.test(secret)) throw new Error(`${keyVariable(role)} is not an agent key`)
  return { Authorization: `Bearer ${secret}` }
}

/**
 * The role named by argv, or by the server name Claude Code passes (`build-backend`). When both
 * are there and disagree, a copy-paste slip in an agent file, it refuses rather than pick one.
 */
export function roleFrom(argv: readonly string[], env: NodeJS.ProcessEnv): string | undefined {
  const named = argv[0]
  const server = env['CLAUDE_CODE_MCP_SERVER_NAME']?.replace(/^build-/, '')
  if (named !== undefined && server !== undefined && named !== server) {
    throw new Error(`the role argument "${named}" does not match the server name "build-${server}"`)
  }
  return named ?? server
}

if (isMain(import.meta)) {
  try {
    const role = roleFrom(process.argv.slice(2), process.env)
    if (!role) throw new Error('usage: node scripts/build-hub-headers.ts <role>')
    const file = fileURLToPath(new URL(`../${BUILD_HUB_ENV_FILE}`, import.meta.url))
    let text: string
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      throw new Error(`no ${BUILD_HUB_ENV_FILE} in the main checkout; run pnpm build-hub:keys`)
    }
    process.stdout.write(`${JSON.stringify(headersFor(role, text))}\n`)
  } catch (error) {
    // Never the key itself: only the reason.
    console.error(`build-hub-headers: ${(error as Error).message}`)
    process.exit(1)
  }
}
