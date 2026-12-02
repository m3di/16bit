import AxeBuilder from '@axe-core/playwright'
import type { Locator, Page } from '@playwright/test'
import { expect, test } from './support/fixtures.ts'

// The comment components (M6-05, BLD-41) on the component kit, until the item page uses them in
// M6-08. The kit is a dev-only route with its own sample data, so nothing is created through the
// API, and every test starts from a fresh page. The kit shows each component twice, once per
// theme; each test runs in both halves. The live list's posts and edits finish after a timer
// (900 ms and 600 ms) in KitComments.vue, which is how the saving states are seen here.

const THEMES = ['Light', 'Dark'] as const
const KIT_SECTIONS = [
  'ReactionPill, React',
  'MentionChip',
  'CommentItem',
  'CommentList, CommentComposer',
]

test.beforeEach(async ({ page }) => {
  await page.goto('/kit')
})

for (const theme of THEMES) {
  test.describe(`${theme} theme`, () => {
    const kitOf = (page: Page) => page.getByRole('region', { name: `${theme} theme` })
    /** The live list: reactions toggle, posting and editing work. */
    const liveList = (page: Page) =>
      kitOf(page).getByRole('region', { name: 'Comments', exact: true })
    const composerOf = (list: Locator) => list.getByRole('textbox', { name: 'Add a comment' })
    const commentButton = (list: Locator) =>
      list.getByRole('button', { name: 'Comment', exact: true })

    test('the @ picker lists everyone, wraps, narrows, and closes on Escape', async ({ page }) => {
      const list = liveList(page)
      const box = composerOf(list)
      await expect(box).toHaveAttribute('aria-autocomplete', 'list')
      await box.click()
      await page.keyboard.type('@')
      const picker = list.getByRole('listbox', { name: 'Mention in Add a comment' })
      const options = picker.getByRole('option')
      // The kit's six people and agents.
      await expect(options).toHaveCount(6)
      await expect(box).toBeFocused()
      const first = options.first()
      const last = options.last()
      await expect(first).toHaveAttribute('aria-selected', 'true')
      await expect(box).toHaveAttribute(
        'aria-activedescendant',
        (await first.getAttribute('id')) ?? '-',
      )

      await page.keyboard.press('ArrowUp')
      await expect(last).toHaveAttribute('aria-selected', 'true')
      await expect(first).toHaveAttribute('aria-selected', 'false')
      await expect(box).toHaveAttribute(
        'aria-activedescendant',
        (await last.getAttribute('id')) ?? '-',
      )
      await page.keyboard.press('ArrowDown')
      await expect(first).toHaveAttribute('aria-selected', 'true')

      await page.keyboard.type('to')
      await expect(options).toHaveCount(1)
      await expect(options).toContainText('Tomas')
      await expect(list.getByRole('status').filter({ hasText: 'suggestion' })).toHaveText(
        '1 suggestion. Up and Down to choose, Enter to mention.',
      )

      await page.keyboard.press('Escape')
      await expect(picker).toBeHidden()
      await expect(box).not.toHaveAttribute('aria-activedescendant', /./)
      await expect(box).toHaveText('@to')
      await expect(box).toBeFocused()
    })

    test('Enter and Tab mention, a typed ID is offered, and Mod-Enter posts', async ({ page }) => {
      const list = liveList(page)
      const box = composerOf(list)
      const picker = list.getByRole('listbox', { name: 'Mention in Add a comment' })
      const options = picker.getByRole('option')
      await expect(list.getByRole('article')).toHaveCount(3)

      await box.click()
      await page.keyboard.type('@to')
      await expect(options).toHaveCount(1)
      await page.keyboard.press('Enter')
      await expect(picker).toBeHidden()
      await expect(box).toHaveText(/^Tomas\s*$/)

      await page.keyboard.type('@qa')
      await expect(options).toHaveCount(1)
      await expect(options).toContainText('qa-agent')
      await page.keyboard.press('Tab')
      await expect(picker).toBeHidden()
      await expect(box).toBeFocused()
      await expect(box).toContainText('qa-agent Agent')

      // Nobody here is known by this ID, so the picker offers the ID itself (Q5).
      await page.keyboard.type('@7f3c9a21e4b04d6c')
      await expect(options).toHaveCount(1)
      await expect(options).toContainText('Mention by ID')
      await expect(options).toContainText('7f3c9a21e4b04d6c')
      await page.keyboard.press('Enter')
      await expect(picker).toBeHidden()
      // Named by its short ID, never the whole ID or an invented name.
      await expect(box).toContainText('7f3c9a21')
      await expect(box).not.toContainText('7f3c9a21e4b04d6c')
      // The picker inserts the ID only: no mention carries a label to show as a name (review 1).
      const mentions = box.locator('[data-type="mention"]')
      await expect(mentions).toHaveCount(3)
      await expect(box.locator('[data-type="mention"][data-label]')).toHaveCount(0)

      await page.keyboard.press('ControlOrMeta+Enter')
      await expect(list.getByRole('button', { name: 'Posting' })).toBeDisabled()
      await expect(list.getByRole('article')).toHaveCount(4)
      const posted = list.getByRole('article').last()
      await expect(posted).toHaveAccessibleName('Comment by Sara')
      await expect(posted).toContainText('Tomas')
      await expect(posted).toContainText('qa-agent Agent')
      await expect(posted).toContainText('7f3c9a21, name not available')
      // The draft is cleared once the comment is stored.
      await expect(box).toHaveText('')
      await expect(commentButton(list)).toBeDisabled()
    })

    test('Enter alone adds a line; the button posts both lines', async ({ page }) => {
      const list = liveList(page)
      const box = composerOf(list)
      const button = commentButton(list)
      await expect(button).toBeDisabled()
      await box.click()
      await page.keyboard.type('Line one')
      await page.keyboard.press('Enter')
      await page.keyboard.type('Line two')
      await expect(box).toContainText('Line one')
      await expect(box).toContainText('Line two')
      await expect(button).toBeEnabled()
      await expect(list.getByRole('article')).toHaveCount(3)

      await button.click()
      await expect(list.getByRole('button', { name: 'Posting' })).toBeDisabled()
      await expect(list.getByRole('article')).toHaveCount(4)
      const posted = list.getByRole('article').last()
      await expect(posted.getByText('Line one', { exact: true })).toBeVisible()
      await expect(posted.getByText('Line two', { exact: true })).toBeVisible()
    })

    test('a failed post is announced and keeps the draft', async ({ page }) => {
      const list = liveList(page)
      const box = composerOf(list)
      await list.getByRole('checkbox', { name: 'Fail the next post (kit only)' }).check()
      await box.click()
      await page.keyboard.type('Can you run the Android cases again?')
      await commentButton(list).click()
      await expect(list.getByRole('button', { name: 'Posting' })).toBeDisabled()
      await expect(list.getByRole('alert')).toHaveText(
        'Your comment was not posted. The server did not answer. Try again.',
      )
      await expect(box).toHaveText('Can you run the Android cases again?')
      await expect(box).toBeEditable()
      await expect(list.getByRole('article')).toHaveCount(3)

      // The next post goes through, and the error goes with the draft.
      await commentButton(list).click()
      await expect(list.getByRole('article')).toHaveCount(4)
      await expect(list.getByRole('alert')).toHaveCount(0)
      await expect(box).toHaveText('')
    })

    test('a composer that is saving is read-only and says Posting', async ({ page }) => {
      const kit = kitOf(page)
      const saving = kit
        .locator('form')
        .filter({ has: page.getByRole('button', { name: 'Posting' }) })
      await expect(saving).toHaveCount(1)
      await expect(saving).toHaveAttribute('aria-busy', 'true')
      const box = saving.getByRole('textbox', { name: 'Add a comment' })
      await expect(box).toContainText('Pushing the fix for the force-closed case now.')
      await expect(box).not.toBeEditable()
      await expect(saving.getByRole('button', { name: 'Posting' })).toBeDisabled()
      await expect(
        saving.getByRole('status').filter({ hasText: 'Posting your comment' }),
      ).toHaveCount(1)
    })

    test('a pill toggles, React adds a kind, and focus lands on its pill', async ({ page }) => {
      const list = liveList(page)
      const kofi = list.getByRole('article', { name: 'Comment by Kofi' })
      const agree = kofi.getByRole('button', { name: /^Agree, / })
      await expect(agree).toHaveAccessibleName('Agree, 2 reactions')
      await expect(agree).toHaveAttribute('aria-pressed', 'true')
      await agree.click()
      await expect(agree).toHaveAttribute('aria-pressed', 'false')
      await expect(agree).toHaveAccessibleName('Agree, 1 reaction')
      await agree.click()
      await expect(agree).toHaveAttribute('aria-pressed', 'true')
      await expect(agree).toHaveAccessibleName('Agree, 2 reactions')

      // Agree already has a pill, so React offers Seen only.
      const react = kofi.getByRole('button', { name: 'React', exact: true })
      await expect(react).toHaveAttribute('aria-expanded', 'false')
      await react.click()
      await expect(react).toHaveAttribute('aria-expanded', 'true')
      const choices = kofi.getByRole('group', { name: 'Add a reaction' }).getByRole('button')
      await expect(choices).toHaveCount(1)
      await expect(choices).toHaveAccessibleName('React with Seen')
      await expect(choices).toBeFocused()
      await page.keyboard.press('Enter')

      const seen = kofi.getByRole('button', { name: 'Seen, 1 reaction' })
      await expect(seen).toHaveAttribute('aria-pressed', 'true')
      await expect(seen).toBeFocused()
      // Both kinds have pills now, so React is gone; a pill is pressed to add to it.
      await expect(react).toHaveCount(0)
    })

    test('Escape folds React away and focus returns to it', async ({ page }) => {
      const list = liveList(page)
      const sara = list.getByRole('article', { name: 'Comment by Sara' })
      const react = sara.getByRole('button', { name: 'React', exact: true })
      await react.click()
      const group = sara.getByRole('group', { name: 'Add a reaction' })
      await expect(group.getByRole('button')).toHaveCount(2)
      await expect(group.getByRole('button', { name: 'React with Agree' })).toBeFocused()
      await page.keyboard.press('Escape')
      await expect(group).toBeHidden()
      await expect(react).toHaveAttribute('aria-expanded', 'false')
      await expect(react).toBeFocused()
      await expect(sara.getByRole('button', { name: /reactions?$/ })).toHaveCount(0)
    })

    test('a viewer sees pills as text, no React, and a note instead of the composer', async ({
      page,
    }) => {
      const kit = kitOf(page)
      const readOnly = kit.getByRole('article', { name: 'Comment by 7f3c9a21' })
      await expect(readOnly).toContainText('Agree, 1 reaction')
      await expect(readOnly.getByRole('button')).toHaveCount(0)

      const viewer = kit.locator('div:has(> span:text-is("Composer, no permission (viewer)"))')
      await expect(viewer.getByRole('status')).toHaveText(
        'You can read comments here but not add them. Commenters and up can comment.',
      )
      await expect(viewer.getByRole('textbox')).toHaveCount(0)
      await expect(viewer.getByRole('button')).toHaveCount(0)
    })

    test('tombstones say who deleted the comment and offer nothing', async ({ page }) => {
      const kit = kitOf(page)
      const own = kit.getByRole('article').filter({ hasText: 'This comment was deleted.' })
      await expect(own).toHaveCount(1)
      await expect(own).toHaveAccessibleName('Comment by Tomas')
      await expect(own.getByRole('button')).toHaveCount(0)

      const moderated = kit
        .getByRole('article')
        .filter({ hasText: 'This comment was deleted by Priya.' })
      await expect(moderated).toHaveCount(1)
      await expect(moderated).toHaveAccessibleName('Comment by Tomas')
      await expect(moderated.getByRole('button')).toHaveCount(0)
    })

    test('authors and mentions are named, with the Agent tag, or by short ID', async ({ page }) => {
      const kit = kitOf(page)
      const list = liveList(page)

      const kofi = list.getByRole('article', { name: 'Comment by Kofi' })
      await expect(kofi.getByText('Nov 13', { exact: true })).toBeVisible()

      const qa = list.getByRole('article', { name: 'Comment by qa-agent' })
      await expect(qa.getByText('Agent', { exact: true })).toBeVisible()
      await expect(qa.getByText('Today', { exact: true })).toBeVisible()

      const sara = list.getByRole('article', { name: 'Comment by Sara' })
      await expect(sara.getByText('edited', { exact: true })).toBeVisible()
      await expect(sara).toContainText('Tomas, did the live map change the channel settings?')
      await expect(sara).toContainText('review-agent Agent and')
      await expect(sara).toContainText('7f3c9a21, name not available may know too.')
      await expect(sara).not.toContainText('7f3c9a21e4b04d6c')

      // An author the response doesn't name, from an earlier year.
      const unnamed = kit.getByRole('article', { name: 'Comment by 7f3c9a21' })
      await expect(unnamed).toContainText('7f3c9a21, name not available')
      await expect(unnamed.getByText('Dec 30, 2025', { exact: true })).toBeVisible()
      await expect(unnamed).not.toContainText('7f3c9a21e4b04d6c')
    })

    test('the list states: loading, empty with a composer, error, no permission, not found', async ({
      page,
    }) => {
      const kit = kitOf(page)
      const state = (name: string) => kit.getByRole('region', { name, exact: true })

      await expect(state('Comments, loading')).toContainText('Loading comments')
      const empty = state('Empty')
      await expect(empty).toContainText('No comments yet')
      await expect(empty.getByRole('textbox', { name: 'Add a comment' })).toBeVisible()
      await expect(state('Comments, error')).toContainText('Comments could not load')
      await expect(state('Comments, no-permission')).toContainText(
        'You do not have access to these comments',
      )
      await expect(state('Comments, not-found')).toContainText('This item is not available')
      for (const name of [
        'Comments, loading',
        'Comments, error',
        'Comments, no-permission',
        'Comments, not-found',
      ]) {
        // No composer outside ready or empty, and a block's error is not an alert.
        await expect(state(name).getByRole('textbox')).toHaveCount(0)
        await expect(state(name).getByRole('alert')).toHaveCount(0)
      }
    })

    test('editing in place: Save shows Saving, then the new body and "edited"', async ({
      page,
    }) => {
      const list = liveList(page)
      await composerOf(list).click()
      await page.keyboard.type('Pushing the fix now')
      await commentButton(list).click()
      await expect(list.getByRole('article')).toHaveCount(4)
      const mine = list.getByRole('article').last()
      await expect(mine).toContainText('Pushing the fix now')
      await expect(mine.getByText('edited', { exact: true })).toHaveCount(0)

      await mine.getByRole('button', { name: 'Actions for the comment by Sara' }).click()
      await page.getByRole('menuitem', { name: 'Edit', exact: true }).click()
      const edit = mine.getByRole('textbox', { name: 'Edit comment' })
      await expect(edit).toHaveText('Pushing the fix now')
      // The row menu waits while the comment is being edited.
      await expect(
        mine.getByRole('button', { name: 'Actions for the comment by Sara' }),
      ).toHaveCount(0)

      await edit.click()
      await page.keyboard.press('ControlOrMeta+a')
      await page.keyboard.type('Pushed the fix for the force-closed case')
      await mine.getByRole('button', { name: 'Save', exact: true }).click()
      await Promise.all([
        expect(mine.getByRole('button', { name: 'Saving', exact: true })).toBeDisabled(),
        expect(mine.getByRole('button', { name: 'Cancel', exact: true })).toBeDisabled(),
      ])
      await expect(edit).toHaveCount(0)
      await expect(mine).toContainText('Pushed the fix for the force-closed case')
      await expect(mine).not.toContainText('Pushing the fix now')
      await expect(mine.getByText('edited', { exact: true })).toBeVisible()
      await expect(
        mine.getByRole('button', { name: 'Actions for the comment by Sara' }),
      ).toBeVisible()
    })

    test('editing in place: Cancel restores the body', async ({ page }) => {
      const list = liveList(page)
      const sara = list.getByRole('article', { name: 'Comment by Sara' })
      await sara.getByRole('button', { name: 'Actions for the comment by Sara' }).click()
      await page.getByRole('menuitem', { name: 'Edit', exact: true }).click()
      const edit = sara.getByRole('textbox', { name: 'Edit comment' })
      await expect(edit).toContainText('Looking at it now.')
      // The draft's mentions are named in the editor as in the comment.
      await expect(edit).toContainText('Tomas, did the live map')

      await edit.click()
      await page.keyboard.press('ControlOrMeta+a')
      await page.keyboard.type('Scratch that')
      await expect(edit).toHaveText('Scratch that')
      await sara.getByRole('button', { name: 'Cancel', exact: true }).click()
      await expect(edit).toHaveCount(0)
      await expect(sara).toContainText('Looking at it now.')
      await expect(sara).not.toContainText('Scratch that')
    })

    test('axe finds nothing in the comment sections, with React and the picker open', async ({
      page,
    }) => {
      const kit = kitOf(page)
      await expect(kit.getByRole('heading', { name: 'CommentList, CommentComposer' })).toBeVisible()
      const marker = `comments-${theme.toLowerCase()}`
      const marked = await kit.evaluate(
        (root, { names, marker }) => {
          let n = 0
          for (const h of Array.from(root.querySelectorAll('section > h3'))) {
            if (!names.includes(h.textContent.trim())) continue
            h.parentElement?.setAttribute('data-qa-axe', marker)
            n++
          }
          return n
        },
        { names: KIT_SECTIONS, marker },
      )
      expect(marked).toBe(KIT_SECTIONS.length)
      const scan = async () => {
        const results = await new AxeBuilder({ page })
          .include(`[data-qa-axe="${marker}"]`)
          .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
          .analyze()
        return results.violations.map((v) => ({
          rule: v.id,
          nodes: v.nodes.map((node) => node.target.join(' ')),
        }))
      }
      expect(await scan()).toEqual([])

      const list = liveList(page)
      const sara = list.getByRole('article', { name: 'Comment by Sara' })
      await sara.getByRole('button', { name: 'React', exact: true }).click()
      await expect(sara.getByRole('group', { name: 'Add a reaction' })).toBeVisible()
      expect(await scan()).toEqual([])

      await composerOf(list).click()
      await page.keyboard.type('@')
      await expect(list.getByRole('listbox', { name: 'Mention in Add a comment' })).toBeVisible()
      expect(await scan()).toEqual([])
    })
  })
}
