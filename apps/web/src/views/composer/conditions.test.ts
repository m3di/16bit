import type { Attribute } from '@16bit/core'
import { describe, expect, it } from 'vitest'
import { operatorsFor } from './conditions.ts'

const due = (config: { includeTime: boolean; freshFor?: string }): Attribute => ({
  workspaceId: 'w1',
  id: 'due',
  hubId: 'h1',
  name: 'Due',
  type: 'date',
  indexed: true,
  version: 0,
  config,
})

describe('operatorsFor', () => {
  it('offers is_stale on a date with freshFor, and not on one without (D69)', () => {
    expect(operatorsFor(due({ includeTime: true, freshFor: 'PT2H' }))).toContain('is_stale')
    expect(operatorsFor(due({ includeTime: false, freshFor: 'P1D' }))).toContain('is_stale')
    expect(operatorsFor(due({ includeTime: true }))).toEqual([
      'eq',
      'neq',
      'gt',
      'gte',
      'lt',
      'lte',
      'is_empty',
      'is_not_empty',
    ])
  })

  it('offers nothing without an attribute', () => {
    expect(operatorsFor(undefined)).toEqual([])
  })
})
