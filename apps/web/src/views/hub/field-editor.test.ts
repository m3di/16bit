// @vitest-environment happy-dom
import type { Attribute } from '@16bit/core'
import { describe, expect, it } from 'vitest'
import { mountIn, typeInto } from '../../test/mount.ts'
import FieldEditor from './FieldEditor.vue'
import { attributes } from './fixtures.test-utils.ts'

// The New item form, the item panel, and the item page all edit values through FieldEditor.
// A typed value must reach `commit` as the stored type, for every type with a text input
// (issue 155).

const [text, , number] = attributes as [Attribute, Attribute, Attribute]
const date: Attribute = { ...text, id: 'due', type: 'date', config: { includeTime: false } }
const link: Attribute = { ...text, id: 'link', type: 'url', config: {} }

function editor(attribute: Attribute, value?: unknown) {
  const commits: unknown[] = []
  const view = mountIn(FieldEditor, {
    attribute,
    value,
    onCommit: (v: unknown) => commits.push(v),
  })
  const input = view.get('input')
  return { input, value: () => (input.element as HTMLInputElement).value, commits }
}

describe('FieldEditor label', () => {
  it('shows the label, or keeps it for screen readers only with labelHidden', () => {
    const shown = mountIn(FieldEditor, { attribute: text, value: 'x' }).get('label')
    expect(shown.classes()).not.toContain('sr-only')
    const hidden = mountIn(FieldEditor, { attribute: text, value: 'x', labelHidden: true }).get(
      'label',
    )
    expect(hidden.attributes('class')).toBe('sr-only')
  })
})

describe('FieldEditor commits', () => {
  it('saves a typed number as a number on change', async () => {
    const { input, commits } = editor(number)
    expect(input.attributes('type')).toBe('number')
    await typeInto(input, '3')
    await input.trigger('change')
    expect(commits).toEqual([3])
  })

  it('saves an edited number on Enter', async () => {
    const { input, value, commits } = editor(number, 3)
    expect(value()).toBe('3')
    await typeInto(input, '8')
    await input.trigger('keydown', { key: 'Enter' })
    expect(commits).toEqual([8])
  })

  it('does not save on the Enter that confirms an IME candidate', async () => {
    const { input, commits } = editor(text, 'Hello')
    await typeInto(input, 'にほん')
    await input.trigger('keydown', { key: 'Enter', isComposing: true })
    await input.trigger('keydown', { key: 'Enter', keyCode: 229 })
    expect(commits).toEqual([])
    // The composed text arrives, then a plain Enter saves it.
    await typeInto(input, '日本')
    await input.trigger('keydown', { key: 'Enter', keyCode: 13 })
    expect(commits).toEqual(['日本'])
  })

  it('sends nothing when the number is unchanged, and clears it when emptied', async () => {
    const { input, commits } = editor(number, 3)
    await input.trigger('change')
    expect(commits).toEqual([])
    await typeInto(input, '')
    await input.trigger('change')
    expect(commits).toEqual([null])
  })

  it('saves text, date, and URL values as typed', async () => {
    for (const [attribute, typed] of [
      [text, 'Hello'],
      [date, '2026-12-01'],
      [link, 'https://16bit.info'],
    ] as const) {
      const { input, commits } = editor(attribute)
      await typeInto(input, typed)
      await input.trigger('change')
      expect(commits).toEqual([typed])
    }
  })
})
