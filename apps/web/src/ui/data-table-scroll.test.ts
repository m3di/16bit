// @vitest-environment client-node
import { defineComponent, h, nextTick, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { findAll, mount, setLayout, type FakeNode } from '../test/fake-dom.ts'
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

// A browser stand-in: the box's size and whether it holds a focusable element are set by the
// test, and the observers record what they watch so the test can report a change.
const layout = { scrollWidth: 300, clientWidth: 300, focusable: false }
const resized: (() => void)[] = []
const mutated: (() => void)[] = []
const disconnected = { count: 0 }
const fakeObserver = (calls: (() => void)[]) =>
  class {
    fn: () => void
    constructor(fn: () => void) {
      this.fn = fn
    }
    observe() {
      calls.push(this.fn)
    }
    disconnect() {
      disconnected.count++
    }
  }
const FakeResizeObserver = fakeObserver(resized)
const FakeMutationObserver = fakeObserver(mutated)

const columns: TableColumn[] = [{ key: 'name', label: 'Name', rowHeader: true }]

function setup(mode: 'static' | 'virtual' = 'static') {
  setLayout((el) => {
    if (el.tag !== 'div') return
    Object.defineProperties(el, {
      scrollWidth: { get: () => layout.scrollWidth },
      clientWidth: { get: () => layout.clientWidth },
      scrollHeight: { value: 100 },
      clientHeight: { value: 100 },
    })
    el.querySelector = (s: string) => (s === 'table' || layout.focusable ? el : null)
  })
  const tableMode = ref<'static' | 'virtual'>(mode)
  const Host = defineComponent({
    render: () =>
      h(
        DataTable<{ id: string; name: string }>,
        {
          caption: 'Roles and what they can do',
          columns,
          rows: [{ id: 'r1', name: 'Viewer' }],
          mode: tableMode.value,
          minWidth: 420,
        },
        { cell: ({ row }: { row: { name: string } }) => row.name },
      ),
  })
  const mounted = mount(Host, {})
  const box = (): FakeNode => {
    const [found] = findAll(mounted.root, (n) => n.tag === 'div')
    if (!found) throw new Error('no scroll box rendered')
    return found
  }
  return { ...mounted, box, tableMode }
}

const report = (fns: (() => void)[]) => {
  for (const fn of fns) fn()
}

describe('DataTable scroll box, keyboard reach (issue 188)', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    vi.stubGlobal('MutationObserver', FakeMutationObserver)
    Object.assign(layout, { scrollWidth: 300, clientWidth: 300, focusable: false })
    resized.length = 0
    mutated.length = 0
    disconnected.count = 0
  })
  afterEach(() => {
    setLayout(null)
    vi.unstubAllGlobals()
  })

  it('is no tab stop while the table fits', async () => {
    const { box } = setup()
    await nextTick()
    expect(box().props.tabindex).toBeUndefined()
    expect(box().props.role).toBeUndefined()
    expect(box().props['aria-label']).toBeUndefined()
  })

  it('becomes a tab stop named by the caption when it overflows with nothing focusable', async () => {
    layout.scrollWidth = 420
    const { box } = setup()
    await nextTick()
    expect(box().props.tabindex).toBe(0)
    expect(box().props.role).toBe('region')
    expect(box().props['aria-label']).toBe('Roles and what they can do')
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
    expect(box().props.tabindex).toBe(0)
    layout.clientWidth = 600
    layout.scrollWidth = 600
    report(resized)
    await nextTick()
    expect(box().props.tabindex).toBeUndefined()
  })

  it('stops being a tab stop once a control inside can take focus, and back', async () => {
    layout.scrollWidth = 420
    const { box } = setup()
    await nextTick()
    expect(box().props.tabindex).toBe(0)
    layout.focusable = true
    report(mutated)
    await nextTick()
    expect(box().props.tabindex).toBeUndefined()
    layout.focusable = false
    report(mutated)
    await nextTick()
    expect(box().props.tabindex).toBe(0)
  })

  it('is never a stop in virtual mode, whose rows hold the tab stop', async () => {
    layout.scrollWidth = 420
    const { box, tableMode } = setup('virtual')
    await nextTick()
    expect(box().props.tabindex).toBeUndefined()
    expect(resized).toHaveLength(0)
    tableMode.value = 'static'
    await nextTick()
    await nextTick()
    expect(box().props.tabindex).toBe(0)
  })

  it('lets its observers go when unmounted', async () => {
    const { unmount } = setup()
    await nextTick()
    unmount()
    expect(disconnected.count).toBe(2)
  })
})
