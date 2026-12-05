// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mountIn } from '../test/mount.ts'

// ThemeSwitch is one icon button (issue 241): it names and shows the theme a click moves to.

function browser({ stored = null as string | null, dark = false } = {}) {
  window.localStorage.clear()
  if (stored !== null) window.localStorage.setItem('16bit.theme', stored)
  document.documentElement.className = ''
  vi.spyOn(window, 'matchMedia').mockImplementation(
    (query: string) =>
      ({
        matches: dark,
        media: query,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }) as unknown as MediaQueryList,
  )
  return {
    stored: () => window.localStorage.getItem('16bit.theme'),
    htmlClass: () => document.documentElement.className,
  }
}

async function mountSwitch() {
  vi.resetModules()
  const { startTheme } = await import('../theme/theme.ts')
  const { default: ThemeSwitch } = await import('./ThemeSwitch.vue')
  startTheme()
  const view = mountIn(ThemeSwitch)
  const button = view.get('button')
  const glyph = () => button.find('svg').attributes('data-glyph')
  return { button, glyph }
}

describe('ThemeSwitch', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('is a native button with a moon in light mode', async () => {
    browser({ dark: false })
    const { button, glyph } = await mountSwitch()
    expect(button.attributes('type')).toBe('button')
    expect(button.attributes('aria-label')).toBe('Switch to dark theme')
    expect(button.attributes('aria-pressed')).toBeUndefined()
    expect(glyph()).toBe('moon')
  })

  it('shows a sun in dark mode, following the system with no saved choice', async () => {
    browser({ dark: true })
    const { button, glyph } = await mountSwitch()
    expect(button.attributes('aria-label')).toBe('Switch to light theme')
    expect(glyph()).toBe('sun')
  })

  it('a click switches the theme, the icon, and the name at once, and saves the choice', async () => {
    const b = browser({ dark: false })
    const { button, glyph } = await mountSwitch()

    await button.trigger('click')
    expect(b.htmlClass()).toBe('theme-dark')
    expect(b.stored()).toBe('dark')
    expect(button.attributes('aria-label')).toBe('Switch to light theme')
    expect(glyph()).toBe('sun')

    await button.trigger('click')
    expect(b.htmlClass()).toBe('theme-light')
    expect(b.stored()).toBe('light')
    expect(glyph()).toBe('moon')
  })
})
