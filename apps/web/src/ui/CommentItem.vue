<script setup lang="ts">
import type { Comment, ReactionKind } from '@16bit/core'
import { computed, nextTick, ref, watch } from 'vue'
import { shortId } from './actor.ts'
import {
  commentDate,
  kindsToOffer,
  reactionPills,
  tombstoneText,
  type CommentActor,
} from './comments.ts'
import PixelAvatar from './PixelAvatar.vue'
import ReactControl from './ReactControl.vue'
import ReactionPill from './ReactionPill.vue'
import RichTextView from './RichTextView.vue'

// One comment, as in the task mockup: a 20px avatar, the author's name at 500 with the "Agent"
// tag, the date, "edited", the body through RichTextView with its mentions, and the reaction
// pills with the React control. A deleted comment keeps its place as a tombstone (D94): the
// header stays and the body is a note, with no reactions. Edit and delete are the screen's, in
// the `actions` slot on the header's right.
const {
  comment,
  principal,
  me = null,
  canReact,
  pending = [],
  now = null,
} = defineProps<{
  comment: Comment
  /** Names a principal from the response's `principals` (`principalLookup`). */
  principal: (id: string) => CommentActor
  /** The reader's principal ID, to show which pills they pressed. */
  me?: string | null
  /** The reader may react (commenter and up). Without it, pills are text and there is no React. */
  canReact?: boolean
  /** Reaction kinds with a write on its way: their pills and React wait. */
  pending?: readonly ReactionKind[]
  /** The time "Today" is measured from. The clock by default; the kit and tests fix it. */
  now?: Date | null
}>()

const emit = defineEmits<{ react: [kind: ReactionKind, on: boolean] }>()
defineSlots<{
  /** Edit and delete, on the header's right. */
  actions?: () => unknown
  /** Replaces the body, as an editor does while its author edits it. Not on a tombstone. */
  body?: (props: { comment: Comment }) => unknown
}>()

const author = computed(() => principal(comment.author))
const nameOf = (id: string) => {
  const p = principal(id)
  return p.kind === 'unknown' ? shortId(id) : p.name
}
const deleted = computed(() => comment.deletedAt !== undefined)
const date = computed(() => commentDate(comment.createdAt, now ?? undefined))
const pills = computed(() => (deleted.value ? [] : reactionPills(comment.reactions, me)))
const offer = computed(() => (deleted.value || !canReact ? [] : kindsToOffer(comment.reactions)))

// A reaction added through React becomes a pill; focus follows it there once it shows, so it is
// not left on a button that went away.
const pillRefs = new Map<ReactionKind, { focus: () => void }>()
function setPillRef(kind: ReactionKind, el: unknown) {
  if (el && typeof el === 'object' && 'focus' in el) pillRefs.set(kind, el as { focus: () => void })
  else pillRefs.delete(kind)
}
const focusKind = ref<ReactionKind | null>(null)
function add(kind: ReactionKind) {
  focusKind.value = kind
  emit('react', kind, true)
}
// The target lasts until the next change to the pills, or until its write ends without a pill
// (it failed). Otherwise a pill someone else adds later would pull focus, perhaps out of the
// composer.
watch(pills, async (next) => {
  const kind = focusKind.value
  focusKind.value = null
  if (!kind || !next.some((p) => p.kind === kind)) return
  await nextTick()
  pillRefs.get(kind)?.focus()
})
watch(
  () => focusKind.value !== null && pending.includes(focusKind.value),
  (waiting, was) => {
    const kind = focusKind.value
    if (was && !waiting && kind && !pills.value.some((p) => p.kind === kind)) {
      focusKind.value = null
    }
  },
)
</script>

<template>
  <article
    class="flex gap-2.5"
    :aria-label="`Comment by ${author.kind === 'unknown' ? shortId(author.id) : author.name}`"
    :data-comment="comment.id"
    :data-deleted="deleted ? 'true' : undefined"
  >
    <PixelAvatar :id="comment.author" :size="20" class="mt-0.5" />
    <div class="flex min-w-0 flex-1 flex-col gap-1.5">
      <div class="flex flex-wrap items-baseline gap-x-1.5">
        <span
          v-if="author.kind === 'unknown'"
          class="font-mono text-secondary text-ink3"
          title="Name not available"
          >{{ shortId(author.id) }}<span class="sr-only">, name not available</span></span
        >
        <span v-else class="font-medium text-ink">{{ author.name }}</span>
        <span v-if="author.kind === 'agent'" class="text-secondary text-pal-violet-ink">Agent</span>
        <time :datetime="comment.createdAt" :title="date.title" class="text-secondary text-ink3">{{
          date.text
        }}</time>
        <span v-if="comment.editedAt && !deleted" class="text-secondary text-ink3">edited</span>
        <span v-if="$slots.actions" class="ml-auto self-center"><slot name="actions" /></span>
      </div>
      <p v-if="deleted" class="m-0 text-body text-ink3" data-tombstone>
        {{ tombstoneText(comment, nameOf) }}
      </p>
      <slot v-else name="body" :comment="comment">
        <RichTextView :doc="comment.body" mentions :principal="principal" />
      </slot>
      <div v-if="pills.length || offer.length" class="flex flex-wrap items-center gap-1.5">
        <ReactionPill
          v-for="pill in pills"
          :ref="(el) => setPillRef(pill.kind, el)"
          :key="pill.kind"
          :kind="pill.kind"
          :count="pill.count"
          :pressed="pill.pressed"
          :readonly="!canReact"
          :disabled="pending.includes(pill.kind)"
          @toggle="(on) => emit('react', pill.kind, on)"
        />
        <ReactControl
          :kinds="offer"
          :disabled="offer.some((k) => pending.includes(k))"
          @add="add"
        />
      </div>
    </div>
  </article>
</template>
