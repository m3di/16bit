import { describe, expect, it } from 'vitest'
import {
  createDb,
  DEFAULT_DATABASE_POOL_MAX,
  databasePoolMaxFromEnv,
  poolStats,
} from './database.ts'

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

describe('createDb pool size (D107)', () => {
  it('sizes the pool from poolMax, and reports it to /metrics', async () => {
    // No query runs, so the URL is never connected to.
    const sized = createDb('postgres://nobody@127.0.0.1:1/none', { poolMax: 3 })
    const plain = createDb('postgres://nobody@127.0.0.1:1/none')
    expect(poolStats(sized)?.max).toBe(3)
    expect(poolStats(plain)?.max).toBe(DEFAULT_DATABASE_POOL_MAX)
    await Promise.all([sized.destroy(), plain.destroy()])
  })
})
