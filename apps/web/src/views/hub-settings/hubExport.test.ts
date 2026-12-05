import { describe, expect, it } from 'vitest'
import { fakeApi, json } from '../hub/fixtures.test-utils.ts'
import { countsText, endCounts, exportFileName, exportHub } from './hubExport.ts'

// issue 214, M7-06: "Export hub" saves the NDJSON file as sent, and only once it is whole.

const counts = { items: 2, links: 1, revisions: 1234, comments: 0, principals: 3 }
const ndjson = (lines: unknown[]) => lines.map((l) => `${JSON.stringify(l)}\n`).join('')
const whole = ndjson([{ type: 'header' }, { type: 'item' }, { type: 'end', counts }])
const ndjsonResponse = (body: string) =>
  new Response(body, { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } })

describe('exportHub', () => {
  it('asks for the hub’s export and keeps the file as sent', async () => {
    const api = fakeApi(() => ndjsonResponse(whole))
    const result = await exportHub('w 1', 'h1', 'PT-2', api.fetchFn)
    expect(api.calls[0]).toMatchObject({
      method: 'GET',
      path: '/v1/workspaces/w%201/hubs/h1/export',
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.fileName).toBe('pt2-export.ndjson')
    expect(result.counts).toEqual(counts)
    expect(await result.file.text()).toBe(whole)
  })

  it('refuses a file cut short', async () => {
    const api = fakeApi(() => ndjsonResponse(ndjson([{ type: 'header' }, { type: 'item' }])))
    expect(await exportHub('w', 'h1', 'PT', api.fetchFn)).toEqual({
      ok: false,
      message: 'The export stopped before it finished. Try again.',
    })
  })

  it('says why it was refused', async () => {
    const answer = async (response: Response) =>
      exportHub('w', 'h1', 'PT', fakeApi(() => response).fetchFn)
    expect(await answer(json({ error: 'forbidden', message: 'x' }, 403))).toMatchObject({
      message: 'Your role does not allow exporting this hub.',
    })
    expect(await answer(json({ error: 'not_found', message: 'x' }, 404))).toMatchObject({
      message: 'This hub is no longer available.',
    })
    expect(await answer(json({ error: 'internal', message: 'disk full' }, 500))).toMatchObject({
      message: 'The hub was not exported. disk full',
    })
  })

  it('says when the server cannot be reached', async () => {
    const result = await exportHub('w', 'h1', 'PT', () => Promise.reject(new TypeError('x')))
    expect(result.ok).toBe(false)
    expect(!result.ok && result.message).toContain('could not be reached')
  })
})

describe('export helpers', () => {
  it('names the file from the prefix', () => {
    expect(exportFileName('BLD')).toBe('bld-export.ndjson')
    expect(exportFileName('--')).toBe('hub-export.ndjson')
  })

  it('reads the end line only', async () => {
    expect(await endCounts(new Blob([whole]))).toEqual(counts)
    expect(await endCounts(new Blob(['{"type":"end"']))).toBeNull()
    expect(await endCounts(new Blob([]))).toBeNull()
  })

  it('words the counts', () => {
    expect(countsText(counts)).toBe('2 items, 1 link, 1,234 revisions, 0 comments')
  })
})
