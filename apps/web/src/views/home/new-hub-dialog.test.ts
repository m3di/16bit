// @vitest-environment happy-dom
import type { CreateHub } from '@16bit/core'
import { describe, expect, it } from 'vitest'
import { flush, mountIn, typeInto } from '../../test/mount.ts'
import { PREFIX_TAKEN, type CreateHubResult } from './newHub.ts'
import NewHubDialog from './NewHubDialog.vue'

// issue 177: a prefix another hub in the workspace has (409 prefix_taken, D56) shows on the
// ID prefix field, not as a notice under the form, and the dialog stays open to fix it.

function mountDialog(answers: CreateHubResult[]) {
  const sent: CreateHub[] = []
  const created: unknown[] = []
  const view = mountIn(NewHubDialog, {
    open: true,
    workspaceName: 'Parcel Tracker',
    create: (body: CreateHub) => {
      sent.push(body)
      return Promise.resolve(answers.shift() ?? { ok: false, message: 'No answer' })
    },
    onCreated: (hub: unknown) => created.push(hub),
  })
  const input = (attr: string) => view.get(`input[${attr}]`)
  return {
    view,
    sent,
    created,
    name: () => input('data-hub-name'),
    prefix: () => input('data-hub-prefix'),
    value: (attr: string) => (input(attr).element as HTMLInputElement).value,
    submit: async () => {
      await view.get('form').trigger('submit')
      await flush()
    },
    notice: () => view.findAll('[data-new-hub-error]'),
  }
}

describe('NewHubDialog with a taken prefix', () => {
  it('shows the refusal on the prefix field and clears it when the prefix changes', async () => {
    const dialog = mountDialog([{ ok: false, message: PREFIX_TAKEN, field: 'idPrefix' }])
    await typeInto(dialog.name(), 'Engineering')
    await typeInto(dialog.prefix(), 'eng')
    await dialog.submit()

    expect(dialog.sent).toEqual([{ name: 'Engineering', color: 'indigo', idPrefix: 'ENG' }])
    expect(dialog.prefix().attributes('aria-invalid')).toBe('true')
    expect(dialog.view.text()).toContain(PREFIX_TAKEN)
    // On the field, not under the form, and nothing was created.
    expect(dialog.notice()).toEqual([])
    expect(dialog.created).toEqual([])
    expect(dialog.name().attributes('aria-invalid')).toBeUndefined()
    // Focus moves to the field, so a screen reader reads its description with the error.
    expect(document.activeElement).toBe(dialog.prefix().element)

    await typeInto(dialog.prefix(), 'eng2')
    await flush()
    expect(dialog.prefix().attributes('aria-invalid')).toBeUndefined()
    expect(dialog.view.text()).not.toContain(PREFIX_TAKEN)
  })

  it('clears the refusal when a prefix that follows the name changes with it', async () => {
    const dialog = mountDialog([{ ok: false, message: PREFIX_TAKEN, field: 'idPrefix' }])
    await typeInto(dialog.name(), 'Engineering')
    await flush()
    await dialog.submit()
    expect(dialog.sent).toEqual([{ name: 'Engineering', color: 'indigo', idPrefix: 'ENG' }])
    expect(dialog.prefix().attributes('aria-invalid')).toBe('true')

    // Same suggestion: still the refused prefix, so the refusal stays.
    await typeInto(dialog.name(), 'Engineering ')
    await flush()
    expect(dialog.value('data-hub-prefix')).toBe('ENG')
    expect(dialog.prefix().attributes('aria-invalid')).toBe('true')

    await typeInto(dialog.name(), 'Platform Engineering')
    await flush()
    expect(dialog.value('data-hub-prefix')).toBe('PE')
    expect(dialog.prefix().attributes('aria-invalid')).toBeUndefined()
    expect(dialog.view.text()).not.toContain(PREFIX_TAKEN)
  })

  it('still shows other refusals under the form', async () => {
    const dialog = mountDialog([{ ok: false, message: 'That hub ID is already used. Try again.' }])
    await typeInto(dialog.name(), 'Engineering')
    // The prefix follows the name once watchers run.
    await flush()
    expect(dialog.value('data-hub-prefix')).toBe('ENG')
    await dialog.submit()

    expect(dialog.prefix().attributes('aria-invalid')).toBeUndefined()
    expect(dialog.notice().map((n) => n.text())).toEqual([
      'That hub ID is already used. Try again.',
    ])
  })
})
