import { Client as McpClient, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { expect } from '@playwright/test'

// MCP helpers shared by the specs that drive agents over `/mcp` with the official SDK client, as
// an agent outside the app would (mcp-exit, m6-exit).
//
// `/mcp` is on the API, not behind the web dev server's `/v1` proxy, and answers only the
// `Host` values in `MCP_ALLOWED_HOSTS`, by default the API's loopback addresses on its port.
// Against an app running elsewhere, set `E2E_MCP_URL`.

/** Where `/mcp` is: `E2E_MCP_URL`, or the API the suite starts or reuses on this machine. */
export function mcpUrl(): string {
  const set = process.env['E2E_MCP_URL']
  if (set) return set
  if (process.env['E2E_BASE_URL']) {
    throw new Error(
      'E2E_BASE_URL points the suite at an app elsewhere, but /mcp is served by its API, not ' +
        "through the web origin: set E2E_MCP_URL to that API's /mcp (for example " +
        'http://127.0.0.1:3000/mcp), with a host its MCP_ALLOWED_HOSTS lists.',
    )
  }
  return `http://${process.env['HOST'] ?? '127.0.0.1'}:${process.env['PORT'] ?? '3000'}/mcp`
}

/** An MCP client signed in with an agent key, over Streamable HTTP. */
export async function connect(url: string, secret: string, name = 'e2e-mcp'): Promise<McpClient> {
  const client = new McpClient({ name, version: '1.0.0' })
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { authorization: `Bearer ${secret}` } },
  })
  await client.connect(transport)
  return client
}

export interface Answer {
  status: number | undefined
  isError: boolean
  body: Record<string, unknown>
}

/** One tool call: the HTTP status the route answered, and its JSON body. */
export async function call(
  client: McpClient,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Answer> {
  const result = await client.callTool({ name, arguments: args })
  return {
    status: (result._meta as { httpStatus?: number } | undefined)?.httpStatus,
    isError: result.isError === true,
    body: (result.structuredContent ?? {}) as Record<string, unknown>,
  }
}

/** A call that must answer `status`; the body is in the message when it doesn't. */
export async function expectCall<T = Record<string, unknown>>(
  client: McpClient,
  name: string,
  args: Record<string, unknown>,
  status = 200,
): Promise<T> {
  const answer = await call(client, name, args)
  expect(answer.status, `${name}: ${JSON.stringify(answer.body)}`).toBe(status)
  expect(answer.isError).toBe(status >= 400)
  return answer.body as T
}

export type { McpClient }
