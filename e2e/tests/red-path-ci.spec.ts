import { expect, test } from '@playwright/test'

// Temporary (PR 391): proves the `End-to-end` check goes red when one shard fails. Reverted in
// the next commit.
test('fails on purpose, to prove the required check goes red', () => {
  expect(1).toBe(2)
})
