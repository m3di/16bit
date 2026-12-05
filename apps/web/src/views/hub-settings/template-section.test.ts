// @vitest-environment happy-dom
import type { HubDescription } from '@16bit/core'
import { describe, expect, it } from 'vitest'
import { flush, mountIn } from '../../test/mount.ts'
import type { ExportTemplateResult } from './template.ts'
import TemplateSection from './TemplateSection.vue'

// issue 212: "Export template" in hub settings (D71) downloads the file, or says why it can't.

const description = {
  hub: { id: 'h1', name: 'Parcel Tracker', idPrefix: 'PT' },
} as unknown as HubDescription

function mountSection(answer: ExportTemplateResult) {
  const asked: unknown[][] = []
  const saved: [string, string][] = []
  const statuses: unknown[][] = []
  const view = mountIn(TemplateSection, {
    workspaceId: 'w',
    description,
    exportTemplate: (...args: unknown[]) => {
      asked.push(args)
      return Promise.resolve(answer)
    },
    download: (text: string, fileName: string) => saved.push([text, fileName]),
    onStatus: (...args: unknown[]) => statuses.push(args),
  })
  const button = view.get('[data-export-template]')
  return { view, button, asked, saved, statuses }
}

describe('TemplateSection', () => {
  it('downloads the template and says so', async () => {
    const section = mountSection({ ok: true, text: '{"a":1}', fileName: 'pt-template.json' })
    expect(section.button.text()).toContain('Export template')
    await section.button.trigger('click')
    await flush()
    expect(section.asked).toEqual([['w', 'h1', 'PT']])
    expect(section.saved).toEqual([['{"a":1}', 'pt-template.json']])
    expect(section.statuses).toEqual([['Exported Parcel Tracker as pt-template.json.', false]])
  })

  it('says why a hub cannot be a template, and downloads nothing', async () => {
    const section = mountSection({
      ok: false,
      message: 'This hub cannot be saved as a template:',
      errors: [{ path: 'attributes.0.config', message: 'A relation into another hub' }],
    })
    await section.button.trigger('click')
    await flush()
    const text = section.view.text()
    expect(text).toContain('This hub cannot be saved as a template:')
    expect(text).toContain('attributes.0.config: A relation into another hub')
    expect(section.saved).toEqual([])
    expect(section.statuses).toEqual([])
  })
})
