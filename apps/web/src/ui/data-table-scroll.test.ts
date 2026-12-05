// @vitest-environment happy-dom
import { defineComponent, h, nextTick, reactive } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { flush, mountIn } from '../test/mount.ts'
import { FOCUSABLE, needsScrollStop, type ScrollBox } from './data-table.ts'
import DataTable, { type TableColumn } from './DataTable.vue'

const boxOf = (size: Partial<ScrollBox>, focusable: unknown = null): ScrollBox => ({
  scrollWidth: 300,
  clientWidth: 300,
  scrollHeight: 200,
  clientHeight: 200,
  querySelector: () => focusable,
  ...size,
})

describe('needsScrollStop', () => {
  it('is a stop when the box overflows sideways and holds nothing focusable', () => {
    expect(needsScrollStop(boxOf({ scrollWidth: 420 }))).toBe(true)
  })

  it('is a stop when the box overflows downwards too', () => {
    expect(needsScrollStop(boxOf({ scrollHeight: 400 }))).toBe(true)
  })

  it('is no stop when nothing overflows', () => {
    expect(needsScrollStop(boxOf({}))).toBe(false)
  })

  it('is no stop when a control inside can take focus, and looks for every kind', () => {
    const asked: string[] = []
    const box = boxOf({ scrollWidth: 420 })
    box.querySelector = (s) => {
      asked.push(s)
      return {}
    }
    expect(needsScrollStop(box)).toBe(false)
    expect(asked).toEqual([FOCUSABLE])
  })

  it('counts enabled controls, links and tab stops, but not disabled ones or tabindex -1', () => {
    for (const part of [
      'a[href]',
      'button:not([disabled])',
      'select:not([disabled])',
      'input:not([disabled])',
      '[tabindex]:not([tabindex="-1"])',
    ])
      expect(FOCUSABLE).toContain(part)
  })
})

// happy-dom has no layout. The scroll box (the div holding the table) gets the size a browser
// would give it from `layout`; other divs measure 0. happy-dom's ResizeObserver never reports, so
// a stand-in records what it watches and the test reports a change. Whether a control inside can
// take focus is real: the cell renders a button, and happy-dom's MutationObserver reports it.
const layout = { scrollWidth: 300, clientWidth: 300 }
const sizes: Record<string, () => number> = {
  scrollWidth: () => layout.scrollWidth,
  clientWidth: () => layout.clientWidth,
  scrollHeight: () => 100,
  clientHeight: () => 100,
}
const isBox = (el: Element) => Array.from(el.children).some((c) => c.tagName === 'TABLE')
const resized: (() => void)[] = []
const watched: Element[] = []
const disconnected = { count: 0 }
let mutationDisconnects: MockInstance | undefined
class FakeResizeObserver {
  fn: () => void
  constructor(fn: () => void) {
    this.fn = fn
  }
  observe(target: Element) {
    resized.push(this.fn)
    watched.push(target)
  }
  unobserve() {}
  disconnect() {
    disconnected.count++
  }
}

const columns: TableColumn[] = [{ key: 'name', label: 'Name', rowHeader: true }]

function setup(mode: 'static' | 'virtual' = 'static') {
  const state = reactive({ mode, focusable: false })
  const Host = defineComponent({
    render: () =>
      h(
        DataTable<{ id: string; name: string }>,
        {
          caption: 'Roles and what they can do',
          columns,
          rows: [{ id: 'r1', name: 'Viewer' }],
          mode: state.mode,
          minWidth: 420,
        },
        {
          cell: ({ row }: { row: { name: string } }) =>
            state.focusable ? h('button', { type: 'button' }, row.name) : row.name,
        },
      ),
  })
  const wrapper = mountIn(Host)
  const box = () => {
    const found = wrapper
      .findAll('div')
      .map((d) => d.element)
      .find(isBox)
    if (!(found instanceof HTMLDivElement)) throw new Error('no scroll box rendered')
    return found
  }
  return { wrapper, box, state }
}

const report = (fns: (() => void)[]) => {
  for (const fn of fns) fn()
}

describe('DataTable scroll box, keyboard reach (issue 188)', () => {
  beforeEach(() => {
    for (const [name, read] of Object.entries(sizes))
      Object.defineProperty(HTMLDivElement.prototype, name, {
        configurable: true,
        get(this: HTMLDivElement) {
          return isBox(this) ? read() : 0
        },
      })
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    mutationDisconnects = vi.spyOn(MutationObserver.prototype, 'disconnect')
    Object.assign(layout, { scrollWidth: 300, clientWidth: 300 })
    resized.length = 0
    watched.length = 0
    disconnected.count = 0
  })
  afterEach(() => {
    for (const name of Object.keys(sizes)) Reflect.deleteProperty(HTMLDivElement.prototype, name)
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('is no tab stop while the table fits', async () => {
    const { box } = setup()
    await nextTick()
    expect(box().getAttribute('tabindex')).toBeNull()
    expect(box().getAttribute('role')).toBeNull()
    expect(box().getAttribute('aria-label')).toBeNull()
  })

  it('becomes a tab stop named by the caption when it overflows with nothing focusable', async () => {
    layout.scrollWidth = 420
    const { box } = setup()
    await nextTick()
    expect(box().getAttribute('tabindex')).toBe('0')
    expect(box().getAttribute('role')).toBe('region')
    expect(box().getAttribute('aria-label')).toBe('Roles and what they can do')
  })

  it('follows the width: a narrower window makes it a stop, a wider one takes it away', async () => {
    const { box } = setup()
    await nextTick()
    // The box and the table are both watched.
    expect(resized).toHaveLength(2)
    layout.clientWidth = 360
    layout.scrollWidth = 420
    report(resized)
    await nextTick()
    expect(box().getAttribute('tabindex')).toBe('0')
    layout.clientWidth = 600
    layout.scrollWidth = 600
    report(resized)
    await nextTick()
    expect(box().getAttribute('tabindex')).toBeNull()
  })

  it('stops being a tab stop once a control inside can take focus, and back', async () => {
    layout.scrollWidth = 420
    const { box, state } = setup()
    await nextTick()
    expect(box().getAttribute('tabindex')).toBe('0')
    state.focusable = true
    await flush()
    expect(box().querySelector('button')).not.toBeNull()
    expect(box().getAttribute('tabindex')).toBeNull()
    state.focusable = false
    await flush()
    expect(box().querySelector('button')).toBeNull()
    expect(box().getAttribute('tabindex')).toBe('0')
  })

  it('is never a stop in virtual mode, whose rows hold the tab stop', async () => {
    layout.scrollWidth = 420
    const { box, state } = setup('virtual')
    await nextTick()
    expect(box().getAttribute('tabindex')).toBeNull()
    // The virtualizer watches the box for its own sizing; the scroll-stop check watches nothing,
    // so the table is not watched and a reported resize does not make the box a stop.
    expect(watched).not.toContain(box().querySelector('table'))
    report(resized)
    await nextTick()
    expect(box().getAttribute('tabindex')).toBeNull()
    state.mode = 'static'
    await nextTick()
    await nextTick()
    expect(box().getAttribute('tabindex')).toBe('0')
  })

  it('lets its observers go when unmounted', async () => {
    const { wrapper } = setup()
    await nextTick()
    wrapper.unmount()
    expect(disconnected.count + (mutationDisconnects?.mock.calls.length ?? 0)).toBe(2)
  })
})
