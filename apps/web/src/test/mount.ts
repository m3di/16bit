import { enableAutoUnmount, mount, type DOMWrapper } from '@vue/test-utils'
import { afterEach } from 'vitest'
import { defineComponent, h, type Component, type Plugin } from 'vue'

// Mounts a component in happy-dom (`// @vitest-environment happy-dom`) with @vue/test-utils.
// Each test's mounts are unmounted after it, so nothing is left in the document.
enableAutoUnmount(afterEach)

/**
 * Mounts `component` with `props` into the document, so focus and `document.activeElement` work.
 * The props are read in a render function, as a parent passes them: a `reactive()` object
 * changed by the test updates the component. `plugins` are installed first, such as a router.
 */
export function mountIn(
  component: Component,
  props: Record<string, unknown> = {},
  plugins: readonly Plugin[] = [],
) {
  const host = defineComponent({ render: () => h(component, props) })
  return mount(host, { attachTo: document.body, global: { plugins: [...plugins] } })
}

/** An element found in a mounted component, by `find` or `get`. */
export type Found = Omit<DOMWrapper<Element>, 'exists'>

/**
 * Types into an input: sets its value and fires `input`, as a keystroke does. Unlike
 * `setValue`, it fires no `change`, which a browser sends only when the reader leaves the field.
 */
export async function typeInto(input: Found, value: string) {
  ;(input.element as HTMLInputElement).value = value
  await input.trigger('input')
}

/** Text without markup, whitespace squeezed. */
export const squeeze = (text: string) => text.replace(/\s+/g, ' ').trim()

/** Lets promises and timers queued so far run, then Vue's updates. */
export const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
