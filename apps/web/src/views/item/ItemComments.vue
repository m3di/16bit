<script setup lang="ts">
import type { Comment, CommentBody, PrincipalRef } from '@16bit/core'
import { computed, defineAsyncComponent, h, nextTick, ref, useTemplateRef } from 'vue'
import {
  BaseButton,
  CommentList,
  ConfirmDialog,
  FormNotice,
  principalLookup,
  RowActionsMenu,
  shortId,
  StateBlock,
  type Actor,
  type RichDoc,
} from '../../ui/index.ts'
import type { CommentAccess, Comments } from './useComments.ts'

// The item page's Comments (M6-08, Q9): the list with its reactions, edit and delete in each
// comment's menu, and the composer under it. Writes wait for the server as the M6-05 components
// show them (Posting, Saving, a waiting pill); a refusal shows where it happened, and a failed
// post or edit keeps the draft.

// Tiptap stays out of the main bundle (docs/DESIGN.md): the composer loads with the page.
const CommentComposer = defineAsyncComponent({
  loader: () => import('../../ui/CommentComposer.vue'),
  loadingComponent: {
    render: () => h(StateBlock, { compact: true, state: 'loading', title: 'Loading the editor' }),
  },
  errorComponent: {
    render: () =>
      h(StateBlock, {
        compact: true,
        state: 'error',
        title: 'The editor could not be loaded',
        message: 'Reload the page to try again.',
      }),
  },
  delay: 0,
  suspensible: false,
})

const {
  comments,
  access,
  principals,
  candidates,
  headingLevel = 2,
  hideComposer,
} = defineProps<{
  comments: Comments
  /** What the reader may do; `null` while that is not known yet. */
  access: CommentAccess | null
  /** Every principal the page can name (D106 and the member list). */
  principals: readonly PrincipalRef[]
  /** Who the `@` picker offers (Q5). */
  candidates: readonly Actor[]
  /** The heading's element (CommentList): deeper in a root view's sections. */
  headingLevel?: 2 | 3 | 4
  /** No comment box under the list: a `comments` block can turn it off (D101). */
  hideComposer?: boolean
}>()

defineSlots<{
  /** "Show more", above the comments, for older ones (a root view's block). */
  more?: () => unknown
}>()

const principal = computed(() => principalLookup(principals))
const nameOf = (id: string) => {
  const p = principal.value(id)
  return p.kind === 'unknown' ? shortId(id) : p.name
}

// ---- posting

const draft = ref<unknown>(null)
const posting = ref(false)
const postError = ref('')
const composer = useTemplateRef<{ focus: () => void }>('composer')

async function post(body: RichDoc) {
  posting.value = true
  postError.value = ''
  const result = await comments.post(body as CommentBody)
  posting.value = false
  if (result.ok) draft.value = null
  else postError.value = result.message
}

const composerState = computed(() => {
  if (!access || hideComposer) return null
  if (!access.comment) return 'no-permission' as const
  return posting.value ? ('saving' as const) : ('ready' as const)
})

// ---- editing in place

// Kept by useComments, which closes the editor when the comment is deleted meanwhile.
const editing = comments.editing
const editDraft = ref<unknown>(null)
const savingEdit = ref(false)
const editError = ref('')
const editor = useTemplateRef<{ focus: () => void }>('editor')

async function startEdit(comment: Comment) {
  editDraft.value = comment.body
  editError.value = ''
  editing.value = comment.id
  await nextTick()
  editor.value?.focus()
}

/** Back to the comment's menu, where the edit started. */
async function endEdit(id: string) {
  editing.value = null
  await nextTick()
  document
    .querySelector<HTMLElement>(`[data-comment="${CSS.escape(id)}"] [aria-haspopup="menu"]`)
    ?.focus()
}

async function saveEdit(id: string, body: RichDoc) {
  savingEdit.value = true
  editError.value = ''
  const result = await comments.edit(id, body as CommentBody)
  savingEdit.value = false
  if (result.ok) await endEdit(id)
  // Deleted meanwhile: the comment is a tombstone now, which has no body to edit in, so
  // useComments closed the editor and put the message in the comments' notice.
  else if (result.error.code !== 'deleted') editError.value = result.message
}

// ---- deleting

const deleting = ref<Comment | null>(null)
const confirmOpen = ref(false)
const deleteBusy = ref(false)
const deleteError = ref('')

function askDelete(comment: Comment) {
  deleting.value = comment
  deleteError.value = ''
  confirmOpen.value = true
}

async function confirmDelete() {
  const comment = deleting.value
  if (!comment) return
  deleteBusy.value = true
  deleteError.value = ''
  const result = await comments.remove(comment.id)
  deleteBusy.value = false
  // Already deleted elsewhere: the list was read again and shows the tombstone.
  if (result.ok || result.error.code === 'deleted') {
    confirmOpen.value = false
    if (editing.value === comment.id) editing.value = null
  } else {
    deleteError.value = result.message
  }
}

/**
 * A deleted comment has no menu, so focus cannot go back to the one that opened the dialog: it
 * goes to the composer instead, when there is one.
 */
function dialogClosed() {
  const c = deleting.value
  if (c && comments.comments.value.find((x) => x.id === c.id)?.deletedAt !== undefined) {
    composer.value?.focus()
  }
}

const deleteTitle = computed(() => {
  const c = deleting.value
  if (!c) return 'Delete this comment?'
  return access?.me === c.author
    ? 'Delete your comment?'
    : `Delete the comment by ${nameOf(c.author)}?`
})

// ---- the menu

function actionsFor(comment: Comment) {
  if (!access || comment.deletedAt !== undefined || editing.value === comment.id) return []
  const items = []
  if (access.edit(comment)) items.push({ key: 'edit', label: 'Edit' })
  if (access.remove(comment)) items.push({ key: 'delete', label: 'Delete', danger: true })
  return items
}

function onAction(comment: Comment, key: string) {
  if (key === 'edit') void startEdit(comment)
  else if (key === 'delete') askDelete(comment)
}
</script>

<template>
  <div class="flex max-w-[620px] flex-col gap-3" data-item-comments>
    <CommentList
      :state="comments.state.value"
      :comments="comments.comments.value"
      :principals="principals"
      :me="access?.me ?? null"
      :can-react="!!access?.react"
      :pending="comments.pending.value"
      :heading-level="headingLevel"
      @react="(id, kind, on) => comments.react(id, kind, on)"
    >
      <template v-if="$slots.more" #more>
        <slot name="more" />
      </template>
      <template #actions="{ comment }">
        <RowActionsMenu
          :label="`Actions for the comment by ${nameOf(comment.author)}`"
          :items="actionsFor(comment)"
          @select="(key) => onAction(comment, key)"
        />
      </template>
      <template #body="{ comment }">
        <CommentComposer
          v-if="editing === comment.id"
          ref="editor"
          v-model="editDraft"
          label="Edit comment"
          submit-text="Save"
          saving-text="Saving"
          saving-status="Saving your comment"
          cancelable
          :state="savingEdit ? 'saving' : 'ready'"
          :error="editError"
          :candidates="candidates"
          :principal="principal"
          @submit="(body: RichDoc) => saveEdit(comment.id, body)"
          @cancel="endEdit(comment.id)"
        />
      </template>
      <template #composer>
        <FormNotice v-if="comments.notice.value" data-comments-notice>
          {{ comments.notice.value }}
          <template #action>
            <BaseButton size="sm" variant="quiet" @click="comments.dismiss()">Dismiss</BaseButton>
          </template>
        </FormNotice>
        <CommentComposer
          v-if="composerState"
          ref="composer"
          v-model="draft"
          :state="composerState"
          :error="postError"
          :candidates="candidates"
          :principal="principal"
          @submit="post"
        />
      </template>
    </CommentList>

    <ConfirmDialog
      v-model:open="confirmOpen"
      :title="deleteTitle"
      message="The comment is replaced by a note that it was deleted, and its reactions go with it. This cannot be undone."
      confirm-label="Delete comment"
      :busy="deleteBusy"
      :error="deleteError"
      @confirm="confirmDelete"
      @close="dialogClosed"
    />
  </div>
</template>
