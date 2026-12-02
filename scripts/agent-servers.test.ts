import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { BUILD_HUB_ROLES } from './build-hub-env.ts'

// D91: the lead's Build hub server is in `.mcp.json`; each agent file declares its own role's
// server inline and lists only its own tools. Whether Claude Code then shows each subagent only
// its own tools is checked by hand on the running team stack (M5-04, #321).

const repo = fileURLToPath(new URL('..', import.meta.url))
const URL_8090 = 'http://127.0.0.1:8090/mcp'
// Plain `node`, never pnpm: the helper must run on the maintainer's host Node (#347).
const helper = (role: string) => `node scripts/build-hub-headers.ts ${role}`

interface Server {
  type?: string
  url?: string
  headersHelper?: string
  headers?: unknown
}

function frontmatter(file: string): Record<string, unknown> {
  const text = readFileSync(file, 'utf8')
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text)
  if (!match?.[1]) throw new Error(`${file} has no frontmatter`)
  return parse(match[1]) as Record<string, unknown>
}

const agentsDir = join(repo, '.claude/agents')
const agents = readdirSync(agentsDir)
  .filter((f) => f.endsWith('.md'))
  .map((f) => ({ file: f, meta: frontmatter(join(agentsDir, f)) }))

describe('Build hub MCP servers (D91)', () => {
  it('.mcp.json declares only build-lead, over http with the lead helper', () => {
    const config = JSON.parse(readFileSync(join(repo, '.mcp.json'), 'utf8')) as {
      mcpServers: Record<string, Server>
    }
    expect(config.mcpServers).toEqual({
      'build-lead': { type: 'http', url: URL_8090, headersHelper: helper('lead') },
    })
  })

  it('every role but the lead has an agent file', () => {
    expect(agents.map((a) => a.meta['name']).sort()).toEqual(
      BUILD_HUB_ROLES.filter((r) => r !== 'lead').sort(),
    )
  })

  for (const { file, meta } of agents) {
    const role = String(meta['name'])
    describe(file, () => {
      it(`declares build-${role} inline, and no other server`, () => {
        const servers = meta['mcpServers'] as unknown[]
        expect(servers).toEqual([
          {
            [`build-${role}`]: { type: 'http', url: URL_8090, headersHelper: helper(role) },
          },
        ])
      })

      it(`lists only its own mcp__build-${role}__* tools`, () => {
        const tools = String(meta['tools'])
          .split(',')
          .map((t) => t.trim())
        const mcp = tools.filter((t) => t.startsWith('mcp__'))
        expect(mcp).toEqual([`mcp__build-${role}__*`])
        expect(tools.some((t) => t.includes('build-lead'))).toBe(false)
      })
    })
  }
})
