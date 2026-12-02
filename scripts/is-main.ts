// Whether a module is the script Node was started with. `import.meta.main` arrived in Node 24;
// without it, compare argv[1] with the module's path, so the team scripts and the MCP
// headersHelper also start on an older Node on the host (#346). Node built-ins only.
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export function isMain(meta: ImportMeta, entry: string | undefined = process.argv[1]): boolean {
  const main = (meta as { main?: boolean }).main
  if (main !== undefined) return main
  if (!entry) return false
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(meta.url))
  } catch {
    return false
  }
}
