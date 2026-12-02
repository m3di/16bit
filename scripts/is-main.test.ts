import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { isMain } from './is-main.ts'

const url = import.meta.url
const self = fileURLToPath(url)

describe('isMain', () => {
  it('uses import.meta.main when Node has it', () => {
    expect(isMain({ url, main: true } as ImportMeta, 'elsewhere.ts')).toBe(true)
    expect(isMain({ url, main: false } as ImportMeta, self)).toBe(false)
  })

  it('falls back to argv[1] on Node older than 24', () => {
    const meta = { url } as ImportMeta
    expect(isMain(meta, self)).toBe(true)
    expect(isMain(meta, fileURLToPath(new URL('./team.ts', url)))).toBe(false)
    expect(isMain(meta, undefined)).toBe(false)
    expect(isMain(meta, '/no/such/file.ts')).toBe(false)
  })
})
