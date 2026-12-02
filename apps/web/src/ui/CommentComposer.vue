<script setup lang="ts">
import { computed, useTemplateRef } from 'vue'
import BaseButton from './BaseButton.vue'
import FormNotice from './FormNotice.vue'
import { isRichTextEmpty, normalizeRichText, type RichDoc } from './rich-text.ts'
import RichTextEditor from './RichTextEditor.vue'
import type { Actor, UnknownActor } from './value-types.ts'

// "Add a comment" from the task mockup: a RichTextEditor for a comment body, with the `@`
// picker (D97) and no toolbar (its shortcuts still work), then the primary Comment button on
// the right. Mod-Enter posts too. The draft is the screen's (`v-model`), so a failed post keeps
// it, and the screen clears it once the comment is stored.
//
// - saving: the editor is read-only and the button says "Posting", until the screen answers.
// - error: the post failed; the message shows as a FormNotice and the draft stays.
// - no-permission: a viewer (D26) sees no editor, only why.
// Imported directly, not from the `ui` barrel: RichTextEditor pulls in Tiptap.
const draft = defineModel<unknown>()

const {
  state = 'ready',
  error = '',
  candidates,
  principal = (id: string): UnknownActor => ({ id, kind: 'unknown' }),
  reason = 'You can read comments here but not add them. Commenters and up can comment.',
} = defineProps<{
  state?: 'ready' | 'saving' | 'no-permission'
  /** Why the last post failed. Shown until the next one. */
  error?: string
  /**
   * Who the `@` picker offers (Q5): the workspace's people, and the agents already on this
   * item (authors and mentions in its comments, values of its actor attributes).
   */
  candidates: readonly Actor[]
  /** Names a mention in a restored draft that no candidate names. */
  principal?: (id: string) => Actor | UnknownActor
  /** The no-permission note. */
  reason?: string
}>()

const emit = defineEmits<{ submit: [body: RichDoc] }>()

const editor = useTemplateRef<{ focus: () => void }>('editor')
defineExpose({ focus: () => editor.value?.focus() })

const body = computed(() => normalizeRichText(draft.value, { mentions: true }))
const empty = computed(() => isRichTextEmpty(body.value))
const saving = computed(() => state === 'saving')

function submit() {
  if (saving.value || empty.value) return
  emit('submit', body.value)
}
</script>

<template>
  <FormNotice v-if="state === 'no-permission'" tone="info" data-comment-composer>{{
    reason
  }}</FormNotice>
  <form
    v-else
    class="flex flex-col gap-2"
    :aria-busy="saving ? 'true' : undefined"
    data-comment-composer
    @submit.prevent="submit"
  >
    <RichTextEditor
      ref="editor"
      v-model="draft"
      label="Add a comment"
      hint="Type @ to mention someone. Ctrl or Cmd and Enter posts."
      :mention-candidates="candidates"
      :principal="principal"
      hide-toolbar
      :disabled="saving"
      submit-shortcut
      @submit="submit"
    />
    <FormNotice v-if="error && !saving">{{ error }}</FormNotice>
    <div class="flex items-center justify-end gap-3">
      <span role="status" class="sr-only">{{ saving ? 'Posting your comment' : '' }}</span>
      <BaseButton type="submit" variant="primary" :disabled="saving || empty">{{
        saving ? 'Posting' : 'Comment'
      }}</BaseButton>
    </div>
  </form>
</template>
