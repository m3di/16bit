import { describe, expect, it } from 'vitest'
import { DEFAULT_DATABASE_POOL_MAX, databasePoolMaxFromEnv } from './database.ts'

describe('databasePoolMaxFromEnv (D107)', () => {
  it('keeps 10 when unset or empty', () => {
    expect(DEFAULT_DATABASE_POOL_MAX).toBe(10)
    expect(databasePoolMaxFromEnv({})).toBe(10)
    expect(databasePoolMaxFromEnv({ DATABASE_POOL_MAX: '' })).toBe(10)
    expect(databasePoolMaxFromEnv({ DATABASE_POOL_MAX: '  ' })).toBe(10)
  })

  it('reads a whole number from 1 to 1,000', () => {
    expect(databasePoolMaxFromEnv({ DATABASE_POOL_MAX: '1' })).toBe(1)
    expect(databasePoolMaxFromEnv({ DATABASE_POOL_MAX: '25' })).toBe(25)
    expect(databasePoolMaxFromEnv({ DATABASE_POOL_MAX: ' 40 ' })).toBe(40)
    expect(databasePoolMaxFromEnv({ DATABASE_POOL_MAX: '1000' })).toBe(1000)
  })

  it('refuses anything else, naming the variable', () => {
    for (const raw of ['0', '-1', '1.5', '1e2', 'ten', '1001', 'Infinity', '0x10']) {
      expect(() => databasePoolMaxFromEnv({ DATABASE_POOL_MAX: raw }), raw).toThrow(
        /DATABASE_POOL_MAX must be a whole number from 1 to 1000/,
      )
    }
  })
})
