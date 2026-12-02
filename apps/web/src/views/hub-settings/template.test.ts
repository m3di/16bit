import { describe, expect, it } from 'vitest'
import { fakeApi, json } from '../../session/fixtures.test-utils.ts'
import { sampleTemplate } from '../home/template-fixtures.test-utils.ts'
import { exportHubTemplate, templateFileName } from './template.ts'

// issue 212: "Export template" in hub settings (D71).

const path = '/v1/workspaces/w/hubs/h1/template'

describe('templateFileName', () => {
  it('names the file after the hub prefix', () => {
    expect(templateFileName('ENG')).toBe('eng-template.json')
    expect(templateFileName('')).toBe('hub-template.json')
  })
})

describe('exportHubTemplate', () => {
  it('keeps the template as the server sent it, compact', async () => {
    const api = fakeApi({ [`GET ${path}`]: () => json(sampleTemplate()) })
    expect(await exportHubTemplate('w', 'h1', 'PT', api.fetchFn)).toEqual({
      ok: true,
      text: JSON.stringify(sampleTemplate()),
      fileName: 'pt-template.json',
    })
  })

  it('refuses an answer that is not a template', async () => {
    const api = fakeApi({ [`GET ${path}`]: () => json({ format: 'other' }) })
    expect(await exportHubTemplate('w', 'h1', 'PT', api.fetchFn)).toEqual({
      ok: false,
      message: 'The template was not exported. The server sent an unexpected response.',
      errors: [],
    })
  })

  it('lists why a hub cannot be a template (422 invalid_template)', async () => {
    const api = fakeApi({
      [`GET ${path}`]: () =>
        json(
          {
            error: 'invalid_template',
            message: 'No',
            errors: [{ path: 'attributes.0.config', message: 'A relation into another hub' }],
          },
          422,
        ),
    })
    expect(await exportHubTemplate('w', 'h1', 'PT', api.fetchFn)).toEqual({
      ok: false,
      message: 'This hub cannot be saved as a template:',
      errors: [{ path: 'attributes.0.config', message: 'A relation into another hub' }],
    })
  })

  it('says why else an export failed', async () => {
    const cases: [number, string, string][] = [
      [404, 'not_found', 'This hub is no longer available.'],
      [403, 'forbidden', 'Your role does not allow exporting this hub.'],
      [500, 'internal', 'The template was not exported. Boom'],
    ]
    for (const [status, error, message] of cases) {
      const api = fakeApi({ [`GET ${path}`]: () => json({ error, message: 'Boom' }, status) })
      expect(await exportHubTemplate('w', 'h1', 'PT', api.fetchFn)).toEqual({
        ok: false,
        message,
        errors: [],
      })
    }
  })
})
