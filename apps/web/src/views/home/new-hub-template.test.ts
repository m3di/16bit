// @vitest-environment client-node
import type { CreateHub, ImportHubTemplate } from '@16bit/core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { findAll, fire, mount, setLayout, type, type FakeNode } from '../../test/fake-dom.ts'
import { PREFIX_TAKEN, type CreateHubResult } from './newHub.ts'
import NewHubDialog from './NewHubDialog.vue'
import { importedHub, sampleTemplate } from './template-fixtures.test-utils.ts'

// issue 212: "From template" in the New hub dialog (D71): pick a file, see what the hub starts with,
// then create it with the template's name, prefix and colour, or the reader's own.

beforeEach(() => {
  vi.stubGlobal('HTMLElement', function HTMLElement() {})
  vi.stubGlobal('document', { activeElement: null, body: {} })
  setLayout((el) => {
    if (el.tag !== 'dialog') return
    Object.assign(el, {
      open: false,
      showModal: () => Object.assign(el, { open: true }),
      close: () => Object.assign(el, { open: false }),
    })
  })
})

afterEach(() => {
  setLayout(null)
  vi.unstubAllGlobals()
})

const textOf = (n: FakeNode): string =>
  n.tag === '#comment' ? '' : n.text + n.children.map(textOf).join('')
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
const fileOf = (text: string) => ({
  name: 't.json',
  size: text.length,
  text: () => Promise.resolve(text),
})

function mountDialog(answers: CreateHubResult[], withImport = true) {
  const created: CreateHub[] = []
  const imported: ImportHubTemplate[] = []
  const done: unknown[] = []
  const { root } = mount(NewHubDialog, {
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
  const byAttr = (attr: string) =>
    findAll(root, (n) => n.tag === 'input' && n.props[attr] !== undefined)[0]
  const field = (attr: string) => {
    const found = byAttr(attr)
    if (!found) throw new Error(`no input with ${attr}`)
    return found
  }
  const form = findAll(root, (n) => n.tag === 'form')[0]
  if (!form) throw new Error('no form')
  const tab = (label: string) => {
    const found = findAll(root, (n) => n.props.role === 'tab' && textOf(n).trim() === label)[0]
    if (!found) throw new Error(`no tab ${label}`)
    return found
  }
  return {
    root,
    created,
    imported,
    done,
    tabs: () => findAll(root, (n) => n.props.role === 'tab').map((n) => textOf(n).trim()),
    tab,
    name: () => byAttr('data-hub-name'),
    prefix: () => byAttr('data-hub-prefix'),
    file: () => byAttr('data-template-file'),
    nameField: () => field('data-hub-name'),
    prefixField: () => field('data-hub-prefix'),
    pick: async (text: string) => {
      const input = byAttr('data-template-file')
      if (!input) throw new Error('no file input')
      fire(input, 'change', { target: { files: [fileOf(text)] } })
      await flush()
    },
    submit: async () => {
      fire(form, 'submit', { preventDefault: () => undefined })
      await flush()
    },
    has: (attr: string) => findAll(root, (n) => n.props[attr] !== undefined).length > 0,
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
    fire(dialog.tab('From template'), 'click')
    await flush()
    // The fields wait for a template to fill them in.
    expect(dialog.name()).toBeUndefined()
    await dialog.submit()
    expect(textOf(dialog.root)).toContain('Choose a template file.')
    expect(dialog.file()?.props['aria-invalid']).toBe('true')
    expect(dialog.imported).toEqual([])
    expect(dialog.created).toEqual([])
  })

  it('previews a template, fills in its name, prefix and colour, and imports it', async () => {
    const dialog = mountDialog([{ ok: true, hub: importedHub }])
    fire(dialog.tab('From template'), 'click')
    await flush()
    await dialog.pick(JSON.stringify(sampleTemplate()))

    const text = textOf(dialog.root)
    expect(text).toContain('3 folders, 2 attributes and 1 root view. No items.')
    expect(text).toContain('Tasks')
    expect(text).toContain('views only')
    expect(text).toContain('Select')
    expect(dialog.name()?.value).toBe('Parcel Tracker')
    expect(dialog.prefix()?.value).toBe('PT')

    type(dialog.prefixField(), 'pt2')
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
    fire(dialog.tab('From template'), 'click')
    await flush()
    await dialog.pick(JSON.stringify(sampleTemplate()))
    type(dialog.nameField(), 'Shipping Ops')
    await flush()
    expect(dialog.prefix()?.value).toBe('PT')
  })

  it('lists what a file holds that cannot be imported, and offers no fields', async () => {
    const dialog = mountDialog([])
    fire(dialog.tab('From template'), 'click')
    await flush()
    await dialog.pick(JSON.stringify({ ...sampleTemplate(), version: 2 }))
    const text = textOf(dialog.root)
    expect(text).toContain('This template cannot be imported:')
    expect(text).toContain('version: Only version 1 templates can be read')
    expect(dialog.has('data-template-preview')).toBe(false)
    expect(dialog.name()).toBeUndefined()
    await dialog.submit()
    expect(dialog.imported).toEqual([])

    await dialog.pick('not json')
    expect(textOf(dialog.root)).toContain('This file is not a hub template. It is not valid JSON.')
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
    fire(dialog.tab('From template'), 'click')
    await flush()
    await dialog.pick(JSON.stringify(sampleTemplate()))
    await dialog.submit()
    expect(dialog.prefix()?.props['aria-invalid']).toBe('true')
    expect(textOf(dialog.root)).toContain(PREFIX_TAKEN)

    type(dialog.prefixField(), 'PT3')
    await flush()
    await dialog.submit()
    expect(textOf(dialog.root)).toContain('The server refused this template:')
    expect(textOf(dialog.root)).toContain('views.0.tree: Bad view')
    expect(dialog.done).toEqual([])
  })

  it('empties the fields on Blank, where the prefix follows the name again', async () => {
    const dialog = mountDialog([])
    fire(dialog.tab('From template'), 'click')
    await flush()
    await dialog.pick(JSON.stringify(sampleTemplate()))
    expect(dialog.nameField().value).toBe('Parcel Tracker')

    fire(dialog.tab('Blank'), 'click')
    await flush()
    expect(dialog.nameField().value).toBe('')
    expect(dialog.prefixField().value).toBe('')
    type(dialog.nameField(), 'Engineering')
    await flush()
    expect(dialog.prefixField().value).toBe('ENG')

    // Back on From template, the file read earlier fills them in again.
    fire(dialog.tab('From template'), 'click')
    await flush()
    expect(dialog.nameField().value).toBe('Parcel Tracker')
    expect(dialog.prefixField().value).toBe('PT')
  })

  it('still creates a blank hub from the Blank tab', async () => {
    const dialog = mountDialog([{ ok: true, hub: importedHub }])
    type(dialog.nameField(), 'Engineering')
    await flush()
    await dialog.submit()
    expect(dialog.created).toEqual([{ name: 'Engineering', color: 'indigo', idPrefix: 'ENG' }])
    expect(dialog.imported).toEqual([])
  })
})
