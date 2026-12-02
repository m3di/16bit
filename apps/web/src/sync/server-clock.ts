import { shallowRef } from 'vue'

// The server's clock as the browser can know it (D69, issue 209). Staleness is measured
// against the server's clock, never the browser's, which may be set wrong. Every API response
// carries an HTTP `Date` header from the server; the offset between it and the browser's clock
// on arrival is kept, and the server's "now" is the browser's clock plus that offset. The header
// has whole seconds, so the estimate is within a second or two of the server's clock, well
// inside `freshFor`'s 1-minute minimum.

/** How often a reader of `serverNow` sees the clock move, so a value turns stale on screen. */
export const SERVER_CLOCK_TICK_MS = 15_000

let offsetMs: number | null = null
const nowMs = shallowRef<number | null>(null)
let timer: ReturnType<typeof setInterval> | null = null

const update = () => {
  nowMs.value = offsetMs === null ? null : Date.now() + offsetMs
}

/** Records a response's `Date` header, read on its arrival. Ignores a missing or bad one. */
export function noteServerDate(header: string | null | undefined, receivedAt = Date.now()) {
  if (!header) return
  const server = Date.parse(header)
  if (Number.isNaN(server)) return
  offsetMs = server - receivedAt
  update()
}

/**
 * The server's clock in epoch milliseconds, or `null` before any response said what it is, in
 * which case nothing is flagged stale. Reactive: it moves every `SERVER_CLOCK_TICK_MS` once
 * something has read it.
 */
export function serverNow(): number | null {
  if (timer === null && typeof setInterval === 'function' && typeof window !== 'undefined') {
    timer = setInterval(update, SERVER_CLOCK_TICK_MS)
  }
  return nowMs.value
}

/** For tests: forget the offset and stop the tick. */
export function resetServerClock() {
  if (timer !== null) clearInterval(timer)
  timer = null
  offsetMs = null
  nowMs.value = null
}
