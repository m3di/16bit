// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { flush, mountIn } from '../../test/mount.ts'
import ExternalKeyDetail from './ExternalKeyDetail.vue'

function detail(writeText: (text: string) => Promise<void>) {
  vi.spyOn(navigator, 'clipboard', 'get').mockReturnValue({ writeText } as unknown as Clipboard)
  const view = mountIn(ExternalKeyDetail, { value: 'src/app.ts' })
  return { button: view.get('button'), status: view.get('[data-copy-status]') }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('ExternalKeyDetail', () => {
  it('copies the key and says so in a live region', async () => {
    const writeText = vi.fn(() => Promise.resolve())
    const d = detail(writeText)
    expect(d.status.attributes('role')).toBe('status')
    expect(d.status.text()).toBe('')
    await d.button.trigger('click')
    await flush()
    expect(writeText).toHaveBeenCalledWith('src/app.ts')
    expect(d.status.text()).toBe('Copied')
  })

  it('says how to copy it by hand when the clipboard refuses', async () => {
    const d = detail(() => Promise.reject(new Error('NotAllowedError')))
    await d.button.trigger('click')
    await flush()
    expect(d.status.text()).toBe('Could not copy. Select the key and copy it yourself.')
  })
})
