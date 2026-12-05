// @vitest-environment happy-dom
import { defineComponent, h, nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mountIn } from '../test/mount.ts'
import FormNotice from './FormNotice.vue'
import ItemPanel from './ItemPanel.vue'

/** A viewport `lg` and up (`wide`) or below it; `changed` crosses it as the window would. */
function viewport(wide: boolean) {
  const state = { wide, changed: undefined as (() => void) | undefined }
  vi.spyOn(window, 'matchMedia').mockImplementation(
    (query: string) =>
      ({
        get matches() {
          return state.wide
        },
        media: query,
        addEventListener: (_: string, fn: () => void) => {
          state.changed = fn
        },
        removeEventListener: () => undefined,
      }) as unknown as MediaQueryList,
  )
  return state
}

afterEach(() => {
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

describe('ItemPanel focus', () => {
  beforeEach(() => {
    viewport(true)
  })

  it('takes focus when it opens, so keyboard and phone users land on it', async () => {
    const view = mountIn(ItemPanel, { title: 'BLD-4' })
    await nextTick()
    expect(document.activeElement).toBe(view.get('h2').element)
  })

  it('leaves focus where it is with keepFocus, as for the arrow keys in a table', async () => {
    mountIn(ItemPanel, { title: 'BLD-4', keepFocus: true })
    await nextTick()
    expect(document.activeElement).toBe(document.body)
  })
})

// Below `lg` the panel is a full-screen sheet over the page (D85): the page's own notice is then
// behind it and inert, so a failed write is reported inside the sheet too (issue 313 review).
describe('ItemPanel as a sheet', () => {
  let screen: ReturnType<typeof viewport>
  beforeEach(() => {
    screen = viewport(false)
    document.documentElement.style.overflow = ''
  })

  const WithNotice = defineComponent({
    setup: () => () =>
      h(
        ItemPanel,
        { title: 'BLD-4', keepFocus: true },
        {
          notice: () => h(FormNotice, null, () => 'Your change to Status was not saved.'),
          default: () => 'Body',
        },
      ),
  })

  it('shows a failed write inside the sheet as an alert, so it is seen and announced', async () => {
    const view = mountIn(WithNotice)
    await nextTick()
    const scroll = view.get('[data-item-panel-scroll]')
    expect(scroll.attributes('role')).toBe('dialog')
    expect(scroll.attributes('aria-modal')).toBe('true')
    const alert = view.get('[data-sheet-notice]').get('[role="alert"]')
    expect(alert.text()).toContain('Your change to Status was not saved.')
    // A sheet covers the table, so it takes focus even with keepFocus.
    expect(document.activeElement?.tagName).toBe('H2')
  })

  it('locks the page behind the sheet and lets it go when it closes', async () => {
    const view = mountIn(WithNotice)
    await nextTick()
    expect(document.documentElement.style.overflow).toBe('hidden')
    view.unmount()
    expect(document.documentElement.style.overflow).toBe('')
  })

  it('falls back to returnFocusTo when nothing outside it had focus', async () => {
    const link = document.createElement('a')
    link.href = '#'
    link.setAttribute('data-item-link', '')
    document.body.append(link)
    const focus = vi.spyOn(link, 'focus')
    const view = mountIn(ItemPanel, { title: 'BLD-4', returnFocusTo: '[data-item-link]' })
    await nextTick()
    view.unmount()
    expect(focus).toHaveBeenCalledOnce()
  })

  it('calls a returnFocusTo function instead, as for a row scrolled out of a virtual table', async () => {
    const querySelector = vi.spyOn(document, 'querySelector')
    const returnFocus = vi.fn()
    const view = mountIn(ItemPanel, { title: 'BLD-4', returnFocusTo: returnFocus })
    await nextTick()
    expect(returnFocus).not.toHaveBeenCalled()
    view.unmount()
    expect(returnFocus).toHaveBeenCalledOnce()
    expect(querySelector).not.toHaveBeenCalled()
  })

  // After a page load on a deep link nothing has focus, so the browser reports the body. Sent
  // back there, focus is lost: the body is no opener, and returnFocusTo runs (issue 314).
  it('does not take the body for the opener, as on a deep link', async () => {
    expect(document.activeElement).toBe(document.body)
    const bodyFocus = vi.spyOn(document.body, 'focus')
    const returnFocus = vi.fn()
    const view = mountIn(ItemPanel, { title: 'BLD-4', returnFocusTo: returnFocus })
    await nextTick()
    view.unmount()
    expect(bodyFocus).not.toHaveBeenCalled()
    expect(returnFocus).toHaveBeenCalledOnce()
  })

  it('gives focus back to what opened it', async () => {
    const opener = document.createElement('button')
    document.body.append(opener)
    opener.focus()
    const returnFocus = vi.fn()
    const view = mountIn(ItemPanel, { title: 'BLD-4', returnFocusTo: returnFocus })
    await nextTick()
    expect(document.activeElement?.tagName).toBe('H2')
    view.unmount()
    expect(document.activeElement).toBe(opener)
    expect(returnFocus).not.toHaveBeenCalled()
  })

  it('leaves the notice to the page once it is a pane again', async () => {
    const view = mountIn(WithNotice)
    await nextTick()
    screen.wide = true
    screen.changed?.()
    await nextTick()
    expect(view.findAll('[data-sheet-notice]')).toHaveLength(0)
    expect(view.findAll('[role="alert"]')).toHaveLength(0)
    expect(view.get('[data-item-panel-scroll]').attributes('role')).toBeUndefined()
    expect(document.documentElement.style.overflow).toBe('')
  })
})
