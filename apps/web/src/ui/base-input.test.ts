// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { mountIn, typeInto } from '../test/mount.ts'
import BaseInput from './BaseInput.vue'

// BaseInput's model is a string for every input type (issue 155). Vue's v-model casts the value
// of an <input type="number"> to a number, and FieldEditor's parser then called .trim() on it.

function mountInput(inputType: 'number' | 'text' | 'date') {
  const updates: unknown[] = []
  const view = mountIn(BaseInput, {
    label: 'Points',
    type: inputType,
    modelValue: '',
    'onUpdate:modelValue': (v: unknown) => updates.push(v),
  })
  return { input: view.get('input'), updates }
}

describe('BaseInput model', () => {
  it('keeps a number input value as the text typed', async () => {
    const { input, updates } = mountInput('number')
    expect(input.attributes('type')).toBe('number')
    await typeInto(input, '3')
    await typeInto(input, '2.50')
    expect(updates).toEqual(['3', '2.50'])
  })

  it('passes text and date values through unchanged', async () => {
    const text = mountInput('text')
    await typeInto(text.input, ' 007 ')
    expect(text.updates).toEqual([' 007 '])
    const date = mountInput('date')
    await typeInto(date.input, '2026-12-01')
    expect(date.updates).toEqual(['2026-12-01'])
  })

  it('waits for an IME composition to end', async () => {
    const { input, updates } = mountInput('text')
    const el = input.element as HTMLInputElement
    el.value = 'に'
    await input.trigger('input', { isComposing: true })
    expect(updates).toEqual([])
    el.value = '日本'
    await input.trigger('compositionend')
    expect(updates).toEqual(['日本'])
  })
})
