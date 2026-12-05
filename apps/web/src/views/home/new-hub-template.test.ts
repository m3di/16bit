// @vitest-environment happy-dom
import type { CreateHub, ImportHubTemplate } from '@16bit/core'
import { describe, expect, it } from 'vitest'
import { flush, mountIn, squeeze, typeInto } from '../../test/mount.ts'
import { PREFIX_TAKEN, type CreateHubResult } from './newHub.ts'
import NewHubDialog from './NewHubDialog.vue'
import { importedHub, sampleTemplate } from './template-fixtures.test-utils.ts'

// issue 212: "From template" in the New hub dialog (D71): pick a file, see what the hub starts with,
// then create it with the template's name, prefix and colour, or the reader's own.

function mountDialog(answers: CreateHubResult[], withImport = true) {
  const created: CreateHub[] = []
  const imported: ImportHubTemplate[] = []
  const done: unknown[] = []
  const view = mountIn(NewHubDialog, {
    open: true,
    workspaceName: 'Parcel Tracker',
    create: (body: CreateHub) => {
      created.push(body)
      return Promise.resolve(answers.shift() ?? { ok: false, message: 'No answer' })
    },
    ...(withImport
      ? {
          importTemplate: (body: ImportHubTemplate) => {
            imported.push(body)
            return Promise.resolve(answers.shift() ?? { ok: false, message: 'No answer' })
          },
        }
      : {}),
    onCreated: (hub: unknown) => done.push(hub),
  })
  const byAttr = (attr: string) => {
    const found = view.find(`input[${attr}]`)
    return found.exists() ? found : undefined
  }
  const valueOf = (attr: string) => (view.get(`input[${attr}]`).element as HTMLInputElement).value
  const tab = (label: string) => {
    const found = view.findAll('[role="tab"]').find((n) => squeeze(n.text()) === label)
    if (!found) throw new Error(`no tab ${label}`)
    return found
  }
  return {
    view,
    created,
    imported,
    done,
    tabs: () => view.findAll('[role="tab"]').map((n) => squeeze(n.text())),
    tab,
    name: () => byAttr('data-hub-name'),
    prefix: () => byAttr('data-hub-prefix'),
    file: () => byAttr('data-template-file'),
    nameField: () => view.get('input[data-hub-name]'),
    prefixField: () => view.get('input[data-hub-prefix]'),
    nameValue: () => valueOf('data-hub-name'),
    prefixValue: () => valueOf('data-hub-prefix'),
    pick: async (text: string) => {
      const input = view.get('input[data-template-file]')
      const file = new File([text], 't.json', { type: 'application/json' })
      Object.defineProperty(input.element, 'files', { value: [file], configurable: true })
      await input.trigger('change')
      await flush()
    },
    submit: async () => {
      await view.get('form').trigger('submit')
      await flush()
    },
    has: (attr: string) => view.find(`[${attr}]`).exists(),
  }
}

describe('NewHubDialog from a template', () => {
  it('offers Blank and From template only when imports can be sent', () => {
    expect(mountDialog([]).tabs()).toEqual(['Blank', 'From template'])
    const plain = mountDialog([], false)
    expect(plain.tabs()).toEqual([])
    expect(plain.name()).toBeDefined()
  })

  it('asks for a file first, and sends nothing without one', async () => {
    const dialog = mountDialog([])
    await dialog.tab('From template').trigger('click')
    await flush()
    // The fields wait for a template to fill them in.
    expect(dialog.name()).toBeUndefined()
    await dialog.submit()
    expect(dialog.view.text()).toContain('Choose a template file.')
    expect(dialog.file()?.attributes('aria-invalid')).toBe('true')
    expect(dialog.imported).toEqual([])
    expect(dialog.created).toEqual([])
  })

  it('previews a template, fills in its name, prefix and colour, and imports it', async () => {
    const dialog = mountDialog([{ ok: true, hub: importedHub }])
    await dialog.tab('From template').trigger('click')
    await flush()
    await dialog.pick(JSON.stringify(sampleTemplate()))

    const text = dialog.view.text()
    expect(text).toContain('3 folders, 2 attributes and 1 root view. No items.')
    expect(text).toContain('Tasks')
    expect(text).toContain('views only')
    expect(text).toContain('Select')
    expect(dialog.nameValue()).toBe('Parcel Tracker')
    expect(dialog.prefixValue()).toBe('PT')

    await typeInto(dialog.prefixField(), 'pt2')
    await flush()
    await dialog.submit()
    expect(dialog.imported).toEqual([
      { template: sampleTemplate(), name: 'Parcel Tracker', idPrefix: 'PT2', color: 'blue' },
    ])
    expect(dialog.created).toEqual([])
    expect(dialog.done).toEqual([importedHub])
  })

  it('keeps the prefix as typed when the name changes', async () => {
    const dialog = mountDialog([])
    await dialog.tab('From template').trigger('click')
    await flush()
    await dialog.pick(JSON.stringify(sampleTemplate()))
    await typeInto(dialog.nameField(), 'Shipping Ops')
    await flush()
    expect(dialog.prefixValue()).toBe('PT')
  })

  it('lists what a file holds that cannot be imported, and offers no fields', async () => {
    const dialog = mountDialog([])
    await dialog.tab('From template').trigger('click')
    await flush()
    await dialog.pick(JSON.stringify({ ...sampleTemplate(), version: 2 }))
    const text = dialog.view.text()
    expect(text).toContain('This template cannot be imported:')
    expect(text).toContain('version: Only version 1 templates can be read')
    expect(dialog.has('data-template-preview')).toBe(false)
    expect(dialog.name()).toBeUndefined()
    await dialog.submit()
    expect(dialog.imported).toEqual([])

    await dialog.pick('not json')
    expect(dialog.view.text()).toContain('This file is not a hub template. It is not valid JSON.')
  })

  it('shows a taken prefix on the field and a refused template as a list', async () => {
    const dialog = mountDialog([
      { ok: false, message: PREFIX_TAKEN, field: 'idPrefix' },
      {
        ok: false,
        message: 'The server refused this template:',
        errors: [{ path: 'views.0.tree', message: 'Bad view' }],
      },
    ])
    await dialog.tab('From template').trigger('click')
    await flush()
    await dialog.pick(JSON.stringify(sampleTemplate()))
    await dialog.submit()
    expect(dialog.prefix()?.attributes('aria-invalid')).toBe('true')
    expect(dialog.view.text()).toContain(PREFIX_TAKEN)

    await typeInto(dialog.prefixField(), 'PT3')
    await flush()
    await dialog.submit()
    expect(dialog.view.text()).toContain('The server refused this template:')
    expect(dialog.view.text()).toContain('views.0.tree: Bad view')
    expect(dialog.done).toEqual([])
  })

  it('empties the fields on Blank, where the prefix follows the name again', async () => {
    const dialog = mountDialog([])
    await dialog.tab('From template').trigger('click')
    await flush()
    await dialog.pick(JSON.stringify(sampleTemplate()))
    expect(dialog.nameValue()).toBe('Parcel Tracker')

    await dialog.tab('Blank').trigger('click')
    await flush()
    expect(dialog.nameValue()).toBe('')
    expect(dialog.prefixValue()).toBe('')
    await typeInto(dialog.nameField(), 'Engineering')
    await flush()
    expect(dialog.prefixValue()).toBe('ENG')

    // Back on From template, the file read earlier fills them in again.
    await dialog.tab('From template').trigger('click')
    await flush()
    expect(dialog.nameValue()).toBe('Parcel Tracker')
    expect(dialog.prefixValue()).toBe('PT')
  })

  it('still creates a blank hub from the Blank tab', async () => {
    const dialog = mountDialog([{ ok: true, hub: importedHub }])
    await typeInto(dialog.nameField(), 'Engineering')
    await flush()
    await dialog.submit()
    expect(dialog.created).toEqual([{ name: 'Engineering', color: 'indigo', idPrefix: 'ENG' }])
    expect(dialog.imported).toEqual([])
  })
})
