import type { Attribute, FolderAttributeDefinition } from '@16bit/core'
import { createSSRApp, h, type Component } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { afterEach, describe, expect, it } from 'vitest'
import { noteServerDate, resetServerClock, serverNow } from '../../sync/server-clock.ts'
import FieldEditor from './FieldEditor.vue'
import {
  buildFreshFor,
  durationText,
  freshForDraft,
  isStaleValue,
  freshForChange,
  staleFilterChoices,
  staleDetail,
  staleLabel,
} from './freshness.ts'
import StaleFilter from './StaleFilter.vue'
import { ValueCell } from './value-cell.ts'

// Freshness in the web app (D69, issue 209): the stale flag by the server's clock, the
// "Fresh for" form fields, and the table's "is stale" filter.

const HOUR = 3_600_000
const date = (id: string, config: Record<string, unknown>, indexed = true): Attribute =>
  ({
    id,
    hubId: 'h',
    name: id.charAt(0).toUpperCase() + id.slice(1),
    type: 'date',
    indexed,
    config: { includeTime: true, ...config },
    version: 1,
  }) as unknown as Attribute

const checked = date('checked', { freshFor: 'PT2H' })
const due = date('due', { includeTime: false, freshFor: 'P1D' })
const plain = date('plain', {})

const now = Date.parse('2026-12-02T12:00:00.000Z')

afterEach(() => {
  resetServerClock()
})

describe('isStaleValue', () => {
  it('flags a value older than freshFor, and not one exactly freshFor old (as is_stale reads it)', () => {
    expect(isStaleValue(checked, new Date(now - 2 * HOUR - 1).toISOString(), now)).toBe(true)
    expect(isStaleValue(checked, new Date(now - 2 * HOUR).toISOString(), now)).toBe(false)
    expect(isStaleValue(checked, new Date(now + HOUR).toISOString(), now)).toBe(false)
  })

  it('counts a calendar date from its UTC midnight', () => {
    // 2026-12-01T00:00Z is 36 hours before noon on the 2nd: past one day.
    expect(isStaleValue(due, '2026-12-01', now)).toBe(true)
    expect(isStaleValue(due, '2026-12-02', now)).toBe(false)
  })

  it('flags nothing without freshFor, without a value, or without the server clock', () => {
    expect(isStaleValue(plain, '2000-01-01T00:00:00.000Z', now)).toBe(false)
    expect(isStaleValue(checked, null, now)).toBe(false)
    expect(isStaleValue(checked, undefined, now)).toBe(false)
    expect(isStaleValue(checked, '2000-01-01T00:00:00.000Z', null)).toBe(false)
  })
})

describe('server clock', () => {
  it('is unknown until a response says, then follows the server, not the browser', () => {
    expect(serverNow()).toBeNull()
    // The server is an hour ahead of this browser.
    const received = Date.now()
    noteServerDate(new Date(received + HOUR).toUTCString(), received)
    const server = serverNow()
    expect(server).not.toBeNull()
    expect(Math.abs((server ?? 0) - (received + HOUR))).toBeLessThan(2_000)
  })

  it('ignores a missing or unreadable Date header', () => {
    noteServerDate(null)
    noteServerDate('not a date')
    expect(serverNow()).toBeNull()
  })
})

describe('Fresh for fields', () => {
  it('builds ISO durations, and none for a blank amount', () => {
    expect(buildFreshFor({ amount: '2', unit: 'hours' })).toEqual({ ok: true, value: 'PT2H' })
    expect(buildFreshFor({ amount: '90', unit: 'minutes' })).toEqual({ ok: true, value: 'PT90M' })
    expect(buildFreshFor({ amount: '7', unit: 'days' })).toEqual({ ok: true, value: 'P7D' })
    expect(buildFreshFor({ amount: '1', unit: 'weeks' })).toEqual({ ok: true, value: 'P1W' })
    expect(buildFreshFor({ amount: ' ', unit: 'hours' })).toEqual({ ok: true, value: null })
  })

  it('refuses what the server would: not a whole number, or outside 1 minute to 366 days', () => {
    expect(buildFreshFor({ amount: '1.5', unit: 'hours' }).ok).toBe(false)
    expect(buildFreshFor({ amount: '0', unit: 'hours' }).ok).toBe(false)
    expect(buildFreshFor({ amount: '-1', unit: 'hours' }).ok).toBe(false)
    expect(buildFreshFor({ amount: '367', unit: 'days' })).toEqual({
      ok: false,
      message: 'From 1 minute to 366 days.',
    })
    expect(buildFreshFor({ amount: '366', unit: 'days' }).ok).toBe(true)
  })

  it('shows a stored duration in its largest whole unit', () => {
    expect(freshForDraft('PT2H')).toEqual({ amount: '2', unit: 'hours' })
    expect(freshForDraft('PT48H')).toEqual({ amount: '2', unit: 'days' })
    expect(freshForDraft('P14D')).toEqual({ amount: '2', unit: 'weeks' })
    expect(freshForDraft('PT90M')).toEqual({ amount: '90', unit: 'minutes' })
    expect(freshForDraft(undefined)).toEqual({ amount: '', unit: 'hours' })
  })

  it('sends nothing for fields left as loaded, even a duration the form rounds', () => {
    // An agent can store PT90S (D69); the form shows "2 minutes". A rename must not send PT2M.
    expect(freshForChange(freshForDraft('PT90S'), 'PT90S')).toBeUndefined()
    expect(freshForChange(freshForDraft('PT2H'), 'PT2H')).toBeUndefined()
    expect(freshForChange(freshForDraft(undefined), undefined)).toBeUndefined()
    // The same duration spelt another way changes nothing either.
    expect(freshForChange({ amount: '24', unit: 'hours' }, 'P1D')).toBeUndefined()
  })

  it('sends a new duration, or null when the amount is cleared', () => {
    expect(freshForChange({ amount: '3', unit: 'minutes' }, 'PT90S')).toBe('PT3M')
    expect(freshForChange({ amount: '2', unit: 'hours' }, undefined)).toBe('PT2H')
    expect(freshForChange({ amount: '2', unit: 'days' }, 'PT2H')).toBe('P2D')
    expect(freshForChange({ amount: '', unit: 'hours' }, 'PT2H')).toBeNull()
    expect(freshForChange({ amount: '', unit: 'minutes' }, 'PT90S')).toBeNull()
  })

  it('says durations in words', () => {
    expect(durationText(2 * HOUR)).toBe('2 hours')
    expect(durationText(60_000)).toBe('1 minute')
    expect(staleLabel(checked)).toBe('Stale: older than 2 hours')
    expect(staleLabel(plain)).toBe('Stale')
    expect(staleDetail(plain)).toBe('')
  })
})

const ssr = (c: Component, props: Record<string, unknown>) =>
  renderToString(createSSRApp({ render: () => h(c, props) }))

describe('stale flag', () => {
  const old = new Date(Date.now() - 3 * HOUR).toISOString()
  const recent = new Date(Date.now() - 10 * 60_000).toISOString()
  const serverSays = () => {
    noteServerDate(new Date().toUTCString())
  }

  it('marks a stale date cell with a labelled warning dot, and leaves a fresh one plain', async () => {
    serverSays()
    const stale = await ssr(ValueCell, { attribute: checked, value: old })
    expect(stale).toContain('data-stale')
    expect(stale).toContain('bg-warning')
    expect(stale).toContain('Stale')
    // The detail is in an sr-only span, not a title that keyboard and touch readers never see.
    expect(stale).toMatch(/<span class="sr-only" data-stale-detail[^>]*>: older than 2 hours</)
    expect(stale).not.toContain('title=')
    const fresh = await ssr(ValueCell, { attribute: checked, value: recent })
    expect(fresh).not.toContain('data-stale')
    // Without freshFor, never.
    expect(await ssr(ValueCell, { attribute: plain, value: old })).not.toContain('data-stale')
    // A past value, as in the history, never.
    expect(
      await ssr(ValueCell, { attribute: checked, value: old, flagStale: false }),
    ).not.toContain('data-stale')
  })

  it('flags nothing before the server clock is known', async () => {
    expect(await ssr(ValueCell, { attribute: checked, value: old })).not.toContain('data-stale')
  })

  it('marks a stale date field on the item page and in the panel', async () => {
    serverSays()
    const html = await ssr(FieldEditor, { attribute: checked, value: old })
    expect(html).toContain('data-stale')
    expect(html).toContain('Stale: older than 2 hours')
    expect(await ssr(FieldEditor, { attribute: checked, value: recent })).not.toContain(
      'data-stale',
    )
  })
})

describe('is stale filter', () => {
  const col = (attribute: Attribute): FolderAttributeDefinition => ({ attribute, required: false })

  it('offers indexed dates with freshFor only', () => {
    const unindexed = date('loose', { freshFor: 'PT1H' }, false)
    expect(
      staleFilterChoices([col(checked), col(plain), col(unindexed), col(due)]).map((a) => a.id),
    ).toEqual(['checked', 'due'])
  })

  it('lists "All items" and one choice per attribute, with the rule under the chosen one', async () => {
    const all = await ssr(StaleFilter, { choices: [checked, due], where: null })
    // The label is BaseSelect's own, inline and visible (BLD-53): "Show" is written once, and a
    // click on it focuses the select.
    const id = /<select[^>]* id="([^"]+)"/.exec(all)?.[1]
    expect(all).toContain('data-label-position="inline"')
    expect(all).toMatch(
      new RegExp(`<label for="${String(id)}" class="[^"]*min-h-7[^"]*">Show</label>`),
    )
    expect(all.match(/>Show</g)).toHaveLength(1)
    expect(all).not.toContain('aria-hidden="true">Show')
    expect(all).not.toContain('sr-only')
    expect(all).toContain('All items')
    expect(all).toContain('Stale Checked')
    expect(all).toContain('Stale Due')
    expect(all).not.toContain('by the server')
    const one = await ssr(StaleFilter, {
      choices: [checked, due],
      where: { attribute: 'checked', op: 'is_stale' },
    })
    expect(one).toContain('Items with no Checked, or one older than 2 hours, by the server')
  })
})
