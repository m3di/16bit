import { describe, expect, it } from 'vitest'
import { fakeApi, json } from '../../session/fixtures.test-utils.ts'
import {
  errorLines,
  importHub,
  MAX_LISTED_ERRORS,
  MAX_TEMPLATE_FILE_BYTES,
  readTemplate,
  readTemplateFile,
} from './hubTemplate.ts'
import { importedHub, sampleTemplate } from './template-fixtures.test-utils.ts'

// issue 212: a new hub from a template file (D71). The file is read and checked here with the
// server's own `checkHubTemplate`, previewed, then sent to `POST /hubs/import`.

describe('readTemplate', () => {
  it('previews folders as a tree, attributes with their types, and counts views', () => {
    const text = JSON.stringify(sampleTemplate(), null, 2)
    const read = readTemplate(text)
    expect(read).toEqual({
      ok: true,
      template: sampleTemplate(),
      preview: {
        name: 'Parcel Tracker',
        color: 'blue',
        idPrefix: 'PT',
        folders: [
          { id: 'tasks', name: 'Tasks', depth: 0, viewsOnly: false },
          { id: 'home', name: 'Home', depth: 0, viewsOnly: true },
          { id: 'done', name: 'Done', depth: 1, viewsOnly: false },
        ],
        attributes: [
          { id: 'title', name: 'Title', type: 'text' },
          { id: 'stage', name: 'Stage', type: 'select' },
        ],
        views: 1,
      },
    })
  })

  it('sends the file as read, not with defaults filled in', () => {
    const read = readTemplate(JSON.stringify(sampleTemplate()))
    expect(read.ok && read.template).toEqual(sampleTemplate())
  })

  it('says a file that is not JSON, or not a template, is not a hub template', () => {
    expect(readTemplate('{nope')).toEqual({
      ok: false,
      message: 'This file is not a hub template. It is not valid JSON.',
      errors: [],
    })
    for (const text of ['[1,2]', '"text"', 'null', '{"name":"x"}']) {
      expect(readTemplate(text)).toEqual({
        ok: false,
        message: 'This file is not a hub template.',
        errors: [],
      })
    }
  })

  it('lists what a template holds that cannot be imported, an unknown version included', () => {
    expect(readTemplate(JSON.stringify({ ...sampleTemplate(), version: 2 }))).toEqual({
      ok: false,
      message: 'This template cannot be imported:',
      errors: [{ path: 'version', message: 'Only version 1 templates can be read' }],
    })
    const t = sampleTemplate()
    const read = readTemplate(
      JSON.stringify({
        ...t,
        folders: t.folders.map((f) => (f.id === 'done' ? { ...f, parentId: 'nowhere' } : f)),
      }),
    )
    expect(read.ok).toBe(false)
    expect(!read.ok && read.errors.map((e) => e.path)).toEqual(['folders.2.parentId'])
  })
})

describe('readTemplateFile', () => {
  it('refuses a file too large before reading it', async () => {
    let read = false
    const result = await readTemplateFile({
      size: MAX_TEMPLATE_FILE_BYTES + 1,
      text: () => {
        read = true
        return Promise.resolve('')
      },
    })
    expect(result).toEqual({
      ok: false,
      message: 'This file is too large to be a hub template.',
      errors: [],
    })
    expect(read).toBe(false)
  })

  it('says when the file cannot be read', async () => {
    const result = await readTemplateFile({ size: 10, text: () => Promise.reject(new Error('x')) })
    expect(result).toEqual({ ok: false, message: 'The file could not be read.', errors: [] })
  })
})

describe('errorLines', () => {
  it('lists the first errors with their paths and counts the rest', () => {
    const errors = Array.from({ length: MAX_LISTED_ERRORS + 2 }, (_, i) => ({
      path: `folders.${String(i)}.name`,
      message: 'Bad',
    }))
    const lines = errorLines(errors)
    expect(lines).toHaveLength(MAX_LISTED_ERRORS + 1)
    expect(lines[0]).toBe('folders.0.name: Bad')
    expect(lines.at(-1)).toBe('and 2 more')
    expect(errorLines([{ path: '', message: 'Too big' }])).toEqual(['Too big'])
  })
})

describe('importHub', () => {
  const body = {
    template: sampleTemplate(),
    name: 'Parcel Tracker',
    idPrefix: 'PT2',
    color: 'blue',
  } as const

  it('posts the template with the chosen name, prefix and colour', async () => {
    const api = fakeApi({ 'POST /v1/workspaces/w/hubs/import': () => json(importedHub, 201) })
    expect(await importHub('w', body, api.fetchFn)).toEqual({ ok: true, hub: importedHub })
    expect(api.calls).toEqual([{ method: 'POST', path: '/v1/workspaces/w/hubs/import', body }])
  })

  it('lists what the server refused in a template (422 invalid_template)', async () => {
    const api = fakeApi({
      'POST /v1/workspaces/w/hubs/import': () =>
        json(
          {
            error: 'invalid_template',
            message: 'Invalid',
            errors: [{ path: 'folders.2.parentId', message: 'Unknown parent' }, { bad: 1 }],
          },
          422,
        ),
    })
    expect(await importHub('w', body, api.fetchFn)).toEqual({
      ok: false,
      message: 'The server refused this template:',
      errors: [{ path: 'folders.2.parentId', message: 'Unknown parent' }],
    })
  })

  it('puts a taken prefix on the prefix field, and says why other refusals happened', async () => {
    const cases: [number, unknown, object][] = [
      [
        409,
        { error: 'prefix_taken', message: 'Taken' },
        {
          message: 'Another hub in this workspace uses this prefix. Choose a different one.',
          field: 'idPrefix',
        },
      ],
      [
        403,
        { error: 'forbidden', message: 'No' },
        { message: 'Your role does not allow creating hubs in this workspace.' },
      ],
      [
        413,
        { error: 'invalid_request', message: 'Too big' },
        { message: 'This template is too large to import.' },
      ],
      [500, { error: 'internal', message: 'Boom' }, { message: 'The hub was not created. Boom' }],
    ]
    for (const [status, answer, expected] of cases) {
      const api = fakeApi({ 'POST /v1/workspaces/w/hubs/import': () => json(answer, status) })
      expect(await importHub('w', body, api.fetchFn)).toEqual({ ok: false, ...expected })
    }
  })
})
