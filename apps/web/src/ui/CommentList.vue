<script setup lang="ts">
import type { Comment, PrincipalRef, ReactionKind } from '@16bit/core'
import { computed, useId } from 'vue'
import CommentItem from './CommentItem.vue'
import { principalLookup } from './comments.ts'
import StateBlock from './StateBlock.vue'

// The Comments section of the task mockup: a 13px heading, the comments oldest first, 16px
// apart, then the composer (the `composer` slot). Its states replace the list at StateBlock's
// compact size: the item page shows it beside other sections, as a root view's blocks are, so
// loading is busy but not a live region and an error is not an alert; the page announces.
// Empty keeps the composer, since the first comment is written there.
export type CommentListState = 'ready' | 'loading' | 'error' | 'no-permission' | 'not-found'

const {
  state = 'ready',
  comments,
  principals,
  me = null,
  canReact,
  pending = {},
  heading = 'Comments',
  headingLevel = 2,
  now = null,
} = defineProps<{
  state?: CommentListState
  comments: readonly Comment[]
  /** The response's `principals` (D106), which name every author, mention and deleter. */
  principals: readonly PrincipalRef[]
  /** The reader's principal ID, for the pills they pressed. */
  me?: string | null
  /** The reader may react (commenter and up). */
  canReact?: boolean
  /** Reaction writes on their way, by comment ID. */
  pending?: Readonly<Record<string, readonly ReactionKind[]>>
  heading?: string
  /**
   * The heading's element only, not its look: 3 inside a page section titled with an h2, 4 for
   * a root view block inside a section of the composer's preview.
   */
  headingLevel?: 2 | 3 | 4
  /** The time "Today" is measured from; the clock by default. */
  now?: Date | null
}>()

const emit = defineEmits<{ react: [commentId: string, kind: ReactionKind, on: boolean] }>()
defineSlots<{
  /** The composer, under the comments. Shown when the list is ready or empty. */
  composer?: () => unknown
  /** Edit and delete for one comment, on its header's right. */
  actions?: (props: { comment: Comment }) => unknown
  /**
   * One comment's body, such as a CommentComposer for the comment being edited. Where it renders
   * nothing (`v-if` false), the comment shows its usual body. Not on a tombstone.
   */
  body?: (props: { comment: Comment }) => unknown
  /** "Show more", above the comments, for older ones. */
  more?: () => unknown
}>()

const headingId = useId()
const principal = computed(() => principalLookup(principals))
const shown = computed(() => (state === 'ready' && comments.length ? 'list' : state))

const TEXT = {
  empty: { title: 'No comments yet', message: '' },
  error: { title: 'Comments could not load', message: 'Reload the page to try again.' },
  'no-permission': {
    title: 'You do not have access to these comments',
    message: 'They are shown to people who can read this item.',
  },
  'not-found': {
    title: 'This item is not available',
    message: 'It may not exist, or it may not be shared with you.',
  },
} as const
</script>

<template>
  <section class="flex flex-col gap-4" :aria-labelledby="headingId" data-comment-list>
    <component :is="`h${String(headingLevel)}`" :id="headingId" class="m-0 text-body font-medium">
      {{ heading }}
    </component>
    <StateBlock v-if="shown === 'loading'" compact state="loading" title="Loading comments" />
    <StateBlock
      v-else-if="shown !== 'list'"
      compact
      :state="shown === 'ready' ? 'empty' : shown"
      :title="TEXT[shown === 'ready' ? 'empty' : shown].title"
      :message="TEXT[shown === 'ready' ? 'empty' : shown].message"
    />
    <template v-else>
      <slot name="more" />
      <ol class="m-0 flex list-none flex-col gap-4 p-0">
        <li v-for="comment in comments" :key="comment.id">
          <CommentItem
            :comment="comment"
            :principal="principal"
            :me="me"
            :can-react="canReact"
            :pending="pending[comment.id] ?? []"
            :now="now"
            @react="(kind, on) => emit('react', comment.id, kind, on)"
          >
            <template v-if="$slots.actions" #actions>
              <slot name="actions" :comment="comment" />
            </template>
            <template v-if="$slots.body" #body>
              <slot name="body" :comment="comment" />
            </template>
          </CommentItem>
        </li>
      </ol>
    </template>
    <slot v-if="shown === 'list' || shown === 'ready'" name="composer" />
  </section>
</template>
