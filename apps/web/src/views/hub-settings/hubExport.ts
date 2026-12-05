import { apiErrorSchema, hubExportEndSchema, type HubExportLine } from '@16bit/core'
import { notifyUnauthorized, type Fetch } from '../../api/client.ts'

// "Export hub" in hub settings (issue 214, D110, M7-06): `GET /v1/workspaces/:w/hubs/:hubId/export`
// streams the whole hub as NDJSON. Hub admins only (`hub.export`). The file is saved as sent;
// its last line, `end`, carries the counts, and a file without it was cut short, so the page
// checks for it before offering the file.

export type HubExportCounts = Extract<HubExportLine, { type: 'end' }>['counts']

export type ExportHubResult =
  | { ok: true; file: Blob; fileName: string; counts: HubExportCounts }
  | { ok: false; message: string }

/** `bld-export.ndjson`, from the hub's ID prefix, which is short, unique and safe. */
export function exportFileName(idPrefix: string): string {
  const base = idPrefix.toLowerCase().replace(/[^a-z0-9]+/g, '')
  return `${base || 'hub'}-export.ndjson`
}

/** The `end` line's counts, or null when the file does not end with one (it was cut short). */
export async function endCounts(file: Blob): Promise<HubExportCounts | null> {
  // The end line is short; reading the tail keeps a large export out of a string.
  const tail = await file.slice(Math.max(0, file.size - 4096)).text()
  const last = tail.trimEnd().split('\n').at(-1) ?? ''
  try {
    const parsed = hubExportEndSchema.safeParse(JSON.parse(last))
    return parsed.success ? parsed.data.counts : null
  } catch {
    return null
  }
}

const count = new Intl.NumberFormat('en')
const plural = (n: number, one: string, many: string) =>
  `${count.format(n)} ${n === 1 ? one : many}`

/** "12 items, 4 links, 40 revisions, 3 comments". */
export function countsText(c: HubExportCounts): string {
  return [
    plural(c.items, 'item', 'items'),
    plural(c.links, 'link', 'links'),
    plural(c.revisions, 'revision', 'revisions'),
    plural(c.comments, 'comment', 'comments'),
  ].join(', ')
}

export async function exportHub(
  workspaceId: string,
  hubId: string,
  idPrefix: string,
  fetchFn: Fetch = (...args) => fetch(...args),
): Promise<ExportHubResult> {
  let response: Response
  try {
    response = await fetchFn(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/hubs/${encodeURIComponent(hubId)}/export`,
      { method: 'GET', headers: { Accept: 'application/x-ndjson' } },
    )
  } catch {
    return { ok: false, message: 'The hub was not exported. The server could not be reached.' }
  }

  if (!response.ok) {
    if (response.status === 401) notifyUnauthorized()
    if (response.status === 404) return { ok: false, message: 'This hub is no longer available.' }
    if (response.status === 401 || response.status === 403) {
      return { ok: false, message: 'Your role does not allow exporting this hub.' }
    }
    const body: unknown = await response.json().catch(() => undefined)
    const error = apiErrorSchema.safeParse(body)
    return {
      ok: false,
      message: `The hub was not exported. ${
        error.success ? error.data.message : `The server answered ${String(response.status)}.`
      }`,
    }
  }

  let file: Blob
  try {
    file = await response.blob()
  } catch {
    return { ok: false, message: 'The export stopped before it finished. Try again.' }
  }
  const counts = await endCounts(file)
  if (!counts) return { ok: false, message: 'The export stopped before it finished. Try again.' }
  // Saved as received: the API already sends it as `application/x-ndjson`.
  return {
    ok: true,
    file,
    fileName: exportFileName(idPrefix),
    counts,
  }
}

/** Saves `file` as a download named `fileName`, through a temporary link. */
export function downloadBlob(file: Blob, fileName: string, doc: Document = document): void {
  const url = URL.createObjectURL(file)
  const link = doc.createElement('a')
  link.href = url
  link.download = fileName
  link.hidden = true
  doc.body.append(link)
  link.click()
  link.remove()
  // Revoked after the click has been handled, so the download has started.
  setTimeout(() => {
    URL.revokeObjectURL(url)
  }, 0)
}
