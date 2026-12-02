import {
  checkHubTemplate,
  hubListEntrySchema,
  type AttributeTypeName,
  type HubTemplate,
  type ImportHubTemplate,
  type PaletteColor,
  type QueryError,
} from '@16bit/core'
import { asRequestError, sendJson, type Fetch } from '../../api/client.ts'
import { createdHub, createRefusal, type CreateHubResult } from './newHub.ts'

// A new hub from a template file (D71, issue 212): the reader picks a file exported from hub
// settings, sees what it holds, and `POST /v1/workspaces/:w/hubs/import` creates the hub. Owners
// and admins only, as for a blank hub (`hub.create`). The file is checked here with the same
// `checkHubTemplate` the server runs, so most problems show before anything is sent; the server
// still has the last word.

/**
 * The largest file read. A template is at most 1 MiB of compact JSON (`MAX_HUB_TEMPLATE_BYTES`),
 * but a file someone indented by hand is larger than that, so the file itself may be bigger;
 * `checkHubTemplate` measures the compact form.
 */
export const MAX_TEMPLATE_FILE_BYTES = 8 * 1024 * 1024

export interface TemplatePreview {
  name: string
  color: PaletteColor
  idPrefix: string
  /** Every folder but the hub, parents first, with its depth under the hub (0 for top level). */
  folders: { id: string; name: string; depth: number; viewsOnly: boolean }[]
  attributes: { id: string; name: string; type: AttributeTypeName }[]
  /** Root views the template carries, the hub's included. */
  views: number
}

export type TemplateRead =
  /** `template` is the file's JSON as read, sent as is: the server reads it again. */
  | { ok: true; template: unknown; preview: TemplatePreview }
  | { ok: false; message: string; errors: readonly QueryError[] }

/** What the dialog shows for a template that holds together. */
export function templatePreview(template: HubTemplate): TemplatePreview {
  const depth = new Map<string, number>([[template.hub.id, -1]])
  const folders = template.folders.map((f) => {
    const d = (depth.get(f.parentId) ?? -1) + 1
    depth.set(f.id, d)
    return { id: f.id, name: f.name, depth: d, viewsOnly: f.viewsOnly === true }
  })
  return {
    name: template.hub.name,
    color: template.hub.color,
    idPrefix: template.hub.idPrefix,
    folders,
    attributes: template.attributes.map((a) => ({ id: a.id, name: a.name, type: a.type })),
    views: template.views.length,
  }
}

const NOT_A_TEMPLATE = 'This file is not a hub template.'

/** Reads a file's text as a template: JSON, then `checkHubTemplate`. */
export function readTemplate(text: string): TemplateRead {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false, message: `${NOT_A_TEMPLATE} It is not valid JSON.`, errors: [] }
  }
  const checked = checkHubTemplate(raw)
  if (!checked.ok) {
    // Something else entirely: its schema errors would say nothing useful.
    const looksLikeOne =
      typeof raw === 'object' && raw !== null && !Array.isArray(raw) && 'format' in raw
    if (!looksLikeOne) return { ok: false, message: NOT_A_TEMPLATE, errors: [] }
    return { ok: false, message: 'This template cannot be imported:', errors: checked.errors }
  }
  return { ok: true, template: raw, preview: templatePreview(checked.template) }
}

/** Reads a picked file, refusing one too large to be a template before reading it. */
export async function readTemplateFile(file: {
  size: number
  text: () => Promise<string>
}): Promise<TemplateRead> {
  if (file.size > MAX_TEMPLATE_FILE_BYTES) {
    return { ok: false, message: 'This file is too large to be a hub template.', errors: [] }
  }
  let text: string
  try {
    text = await file.text()
  } catch {
    return { ok: false, message: 'The file could not be read.', errors: [] }
  }
  return readTemplate(text)
}

/** Sends the import. As for a blank hub, nothing is shown as created until the server answers. */
export async function importHub(
  workspaceId: string,
  body: ImportHubTemplate,
  fetchFn: Fetch = (...args) => fetch(...args),
): Promise<CreateHubResult> {
  try {
    const hub = await sendJson(
      'POST',
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/hubs/import`,
      body,
      hubListEntrySchema,
      fetchFn,
    )
    return createdHub(hub)
  } catch (thrown) {
    const error = asRequestError(thrown)
    if (error.code === 'invalid_template') {
      return {
        ok: false,
        message: 'The server refused this template:',
        errors: queryErrors(error.body?.errors),
      }
    }
    if (error.status === 413) {
      return { ok: false, message: 'This template is too large to import.' }
    }
    return createRefusal(error)
  }
}

/** The `errors` of a 422, kept only where they have the expected shape. */
export function queryErrors(value: unknown): QueryError[] {
  if (!Array.isArray(value)) return []
  return value.filter(
    (e): e is QueryError =>
      typeof e === 'object' &&
      e !== null &&
      typeof (e as QueryError).path === 'string' &&
      typeof (e as QueryError).message === 'string',
  )
}

/** At most this many template errors are listed; the rest are counted. */
export const MAX_LISTED_ERRORS = 8

/** Lines for a list of template errors: `path: message`, then "and N more". */
export function errorLines(errors: readonly QueryError[]): string[] {
  const lines = errors
    .slice(0, MAX_LISTED_ERRORS)
    .map((e) => (e.path ? `${e.path}: ${e.message}` : e.message))
  const more = errors.length - MAX_LISTED_ERRORS
  if (more > 0) lines.push(`and ${String(more)} more`)
  return lines
}
