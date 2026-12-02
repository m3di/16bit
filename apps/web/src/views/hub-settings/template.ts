import { hubTemplateSchema, type QueryError } from '@16bit/core'
import { asRequestError, getJson, type Fetch, type Schema } from '../../api/client.ts'
import { queryErrors } from '../home/hubTemplate.ts'

// "Export template" in hub settings (D71, issue 212): `GET /v1/workspaces/:w/hubs/:hubId/template`
// answers the hub's folders, attributes and root views, without items, as one JSON document.
// Anyone who can read the hub may export it (`hub.read`). The file is what the server sent,
// compact, so it imports as exported.

export type ExportTemplateResult =
  | { ok: true; text: string; fileName: string }
  | { ok: false; message: string; errors: readonly QueryError[] }

/** Checks the answer against the contract and keeps it as sent, not with defaults filled in. */
const asSent: Schema<unknown> = {
  parse: (data) => {
    hubTemplateSchema.parse(data)
    return data
  },
}

/** `eng-template.json`: the hub's ID prefix, which is short, unique in the workspace and safe. */
export function templateFileName(idPrefix: string): string {
  const base = idPrefix.toLowerCase().replace(/[^a-z0-9]+/g, '')
  return `${base || 'hub'}-template.json`
}

export async function exportHubTemplate(
  workspaceId: string,
  hubId: string,
  idPrefix: string,
  fetchFn: Fetch = (...args) => fetch(...args),
): Promise<ExportTemplateResult> {
  try {
    const template = await getJson(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/hubs/${encodeURIComponent(hubId)}/template`,
      asSent,
      fetchFn,
    )
    return { ok: true, text: JSON.stringify(template), fileName: templateFileName(idPrefix) }
  } catch (thrown) {
    const error = asRequestError(thrown)
    if (error.code === 'invalid_template') {
      return {
        ok: false,
        message: 'This hub cannot be saved as a template:',
        errors: queryErrors(error.body?.errors),
      }
    }
    if (error.isNotFound) {
      return { ok: false, message: 'This hub is no longer available.', errors: [] }
    }
    if (error.isNoPermission) {
      return { ok: false, message: 'Your role does not allow exporting this hub.', errors: [] }
    }
    return { ok: false, message: `The template was not exported. ${error.message}`, errors: [] }
  }
}

/** Saves `text` as a download named `fileName`, through a temporary link. */
export function downloadJson(text: string, fileName: string, doc: Document = document): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }))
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
