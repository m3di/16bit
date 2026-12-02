<script setup lang="ts">
import type { Comment, CommentBody, CommentInline, PrincipalRef, ReactionKind } from '@16bit/core'
import { ref } from 'vue'
import {
  CommentItem,
  CommentList,
  kindsToOffer,
  MentionChip,
  principalLookup,
  ReactControl,
  ReactionPill,
  refActor,
  RowActionsMenu,
  type RichDoc,
} from '../../ui/index.ts'
import CommentComposer from '../../ui/CommentComposer.vue'

// The comment components (M6-05) with sample data from the task mockup. "Today" is fixed so
// the dates read the same on every visit.
const now = new Date('2026-11-20T16:00:00Z')

const principals: PrincipalRef[] = [
  { id: 'kofi', name: 'Kofi', kind: 'user' },
  { id: 'sara', name: 'Sara', kind: 'user' },
  { id: 'tomas', name: 'Tomas', kind: 'user' },
  { id: 'priya', name: 'Priya', kind: 'user' },
  { id: 'qa-agent', name: 'qa-agent', kind: 'agent' },
  { id: 'review-agent', name: 'review-agent', kind: 'agent' },
]
const principal = principalLookup(principals)
const candidates = principals.map(refActor)
const me = 'sara'

const text = (t: string): CommentInline => ({ type: 'text', text: t })
const mention = (id: string): CommentInline => ({ type: 'mention', attrs: { id } })
const para = (...content: CommentInline[]): CommentBody => ({
  type: 'doc',
  content: [{ type: 'paragraph', content }],
})
const nameOf = (id: string) => {
  const p = principal(id)
  return p.kind === 'unknown' ? id : p.name
}

const base = { itemId: 'pt-217', hubId: 'parcel', markdown: null }
const comments = ref<Comment[]>([
  {
    ...base,
    id: 'c1',
    seq: 101,
    author: 'kofi',
    body: para(text('Approved. The retry on token refresh is a nice touch.')),
    createdAt: '2026-11-13T10:12:00Z',
    reactions: [{ kind: 'agree', by: ['sara', 'priya'] }],
  },
  {
    ...base,
    id: 'c2',
    seq: 108,
    author: 'qa-agent',
    body: para(
      text(
        '6 of 9 cases pass and 2 are still running. One failed: on Android the notification does not arrive when the app has been force-closed. Steps and logs are on the QA stage.',
      ),
    ),
    createdAt: '2026-11-20T09:40:00Z',
    reactions: [{ kind: 'seen', by: ['sara'] }],
  },
  {
    ...base,
    id: 'c3',
    seq: 112,
    author: 'sara',
    body: para(
      text('Looking at it now. It is probably the background delivery channel. '),
      mention('tomas'),
      text(', did the live map change the channel settings? '),
      mention('review-agent'),
      text(' and '),
      mention('7f3c9a21e4b04d6c'),
      text(' may know too.'),
    ),
    createdAt: '2026-11-20T11:05:00Z',
    editedAt: '2026-11-20T11:07:00Z',
    reactions: [],
  },
])

function react(commentId: string, kind: ReactionKind, on: boolean) {
  const c = comments.value.find((x) => x.id === commentId)
  if (!c) return
  const others = c.reactions.filter((r) => r.kind !== kind)
  const by = (c.reactions.find((r) => r.kind === kind)?.by ?? []).filter((id) => id !== me)
  const next = on ? [...by, me] : by
  c.reactions = [...others, ...(next.length ? [{ kind, by: next }] : [])].sort(
    (a, b) => Number(a.kind === 'seen') - Number(b.kind === 'seen'),
  )
}

const tombstone: Comment = {
  ...base,
  id: 'c4',
  seq: 120,
  author: 'tomas',
  body: null,
  markdown: null,
  createdAt: '2026-11-19T08:00:00Z',
  deletedAt: '2026-11-19T09:00:00Z',
  deletedBy: 'tomas',
  reactions: [],
}
const moderated: Comment = { ...tombstone, id: 'c5', deletedBy: 'priya' }
const byUnknown: Comment = {
  ...base,
  id: 'c6',
  seq: 130,
  author: '7f3c9a21e4b04d6c',
  body: para(text('A removed member wrote this, so their name is not available.')),
  createdAt: '2025-12-30T08:00:00Z',
  reactions: [{ kind: 'agree', by: ['kofi'] }],
}

// The composer: a post takes a moment, and "Fail next" makes the next one fail.
const draft = ref<unknown>(null)
const posting = ref(false)
const failNext = ref(false)
const postError = ref('')
function post(body: RichDoc) {
  posting.value = true
  postError.value = ''
  setTimeout(() => {
    posting.value = false
    if (failNext.value) {
      failNext.value = false
      postError.value = 'Your comment was not posted. The server did not answer. Try again.'
      return
    }
    comments.value.push({
      ...base,
      id: `c${String(comments.value.length + 10)}`,
      seq: 200 + comments.value.length,
      author: me,
      body: body as CommentBody,
      createdAt: new Date().toISOString(),
      reactions: [],
    })
    draft.value = null
  }, 900)
}

// Editing in place: the body slot swaps the comment's body for a composer.
const editing = ref<string | null>(null)
const editDraft = ref<unknown>(null)
const savingEdit = ref(false)
function startEdit(comment: Comment) {
  editDraft.value = comment.body
  editing.value = comment.id
}
function saveEdit(id: string, body: RichDoc) {
  savingEdit.value = true
  setTimeout(() => {
    const c = comments.value.find((x) => x.id === id)
    if (c) {
      c.body = body as CommentBody
      c.editedAt = new Date().toISOString()
    }
    savingEdit.value = false
    editing.value = null
  }, 600)
}

const savingDraft = para(text('Pushing the fix for the force-closed case now.'))
const failedDraft = para(mention('qa-agent'), text(' can you run the Android cases again?'))
const actions = [
  { key: 'edit', label: 'Edit' },
  { key: 'delete', label: 'Delete', danger: true },
]
const listStates = ['loading', 'error', 'no-permission', 'not-found'] as const
const kinds = ['agree', 'seen'] as const
</script>

<template>
  <section class="flex flex-col gap-3">
    <h3 class="m-0 border-b border-line pb-2 text-body font-medium">ReactionPill, React</h3>
    <dl class="m-0 grid grid-cols-[110px_1fr] items-center gap-x-3 gap-y-2.5">
      <dt class="text-ink3">Not pressed</dt>
      <dd class="m-0 flex gap-1.5">
        <ReactionPill v-for="k in kinds" :key="k" :kind="k" :count="2" />
      </dd>
      <dt class="text-ink3">Pressed</dt>
      <dd class="m-0 flex gap-1.5">
        <ReactionPill v-for="k in kinds" :key="k" :kind="k" :count="1" pressed />
      </dd>
      <dt class="text-ink3">Saving</dt>
      <dd class="m-0 flex gap-1.5">
        <ReactionPill kind="agree" :count="3" pressed disabled />
      </dd>
      <dt class="text-ink3">Read only</dt>
      <dd class="m-0 flex gap-1.5">
        <ReactionPill v-for="k in kinds" :key="k" :kind="k" :count="4" readonly />
      </dd>
      <dt class="text-ink3">React</dt>
      <dd class="m-0 flex gap-1.5">
        <ReactControl :kinds="kindsToOffer([])" />
      </dd>
      <dt class="text-ink3">React, one left</dt>
      <dd class="m-0 flex gap-1.5">
        <ReactionPill kind="agree" :count="1" />
        <ReactControl :kinds="kindsToOffer([{ kind: 'agree', by: ['kofi'] }])" />
      </dd>
    </dl>
    <p class="m-0 text-caption text-ink3">
      React offers the kinds no pill shows yet; a pill is pressed to add to it. Viewers get the
      read-only pills and no React.
    </p>
  </section>

  <section class="flex flex-col gap-3">
    <h3 class="m-0 border-b border-line pb-2 text-body font-medium">MentionChip</h3>
    <dl class="m-0 grid grid-cols-[110px_1fr] items-center gap-x-3 gap-y-2.5">
      <dt class="text-ink3">Person</dt>
      <dd class="m-0"><MentionChip :principal="principal('tomas')" /></dd>
      <dt class="text-ink3">Agent</dt>
      <dd class="m-0"><MentionChip :principal="principal('qa-agent')" /></dd>
      <dt class="text-ink3">Not named</dt>
      <dd class="m-0"><MentionChip :principal="principal('7f3c9a21e4b04d6c')" /></dd>
    </dl>
  </section>

  <section class="flex flex-col gap-3">
    <h3 class="m-0 border-b border-line pb-2 text-body font-medium">CommentItem</h3>
    <div class="flex max-w-[620px] flex-col gap-4">
      <span class="text-caption text-ink3">Tombstone, deleted by its author</span>
      <CommentItem :comment="tombstone" :principal="principal" :now="now" can-react />
      <span class="text-caption text-ink3">Tombstone, deleted by a hub admin</span>
      <CommentItem :comment="moderated" :principal="principal" :now="now" can-react />
      <span class="text-caption text-ink3">Author not named, an earlier year, read only</span>
      <CommentItem :comment="byUnknown" :principal="principal" :now="now" />
    </div>
  </section>

  <section class="flex flex-col gap-3">
    <h3 class="m-0 border-b border-line pb-2 text-body font-medium">
      CommentList, CommentComposer
    </h3>
    <div class="flex max-w-[620px] flex-col gap-6">
      <CommentList
        :comments="comments"
        :principals="principals"
        :me="me"
        can-react
        :now="now"
        @react="react"
      >
        <template #actions="{ comment }">
          <RowActionsMenu
            v-if="comment.author === me && !comment.deletedAt && editing !== comment.id"
            :label="`Actions for the comment by ${nameOf(comment.author)}`"
            :items="actions"
            @select="(key) => key === 'edit' && startEdit(comment)"
          />
        </template>
        <template #body="{ comment }">
          <CommentComposer
            v-if="editing === comment.id"
            v-model="editDraft"
            label="Edit comment"
            submit-text="Save"
            saving-text="Saving"
            saving-status="Saving your comment"
            cancelable
            :state="savingEdit ? 'saving' : 'ready'"
            :candidates="candidates"
            :principal="principal"
            @submit="(body) => saveEdit(comment.id, body)"
            @cancel="editing = null"
          />
        </template>
        <template #composer>
          <CommentComposer
            v-model="draft"
            :state="posting ? 'saving' : 'ready'"
            :error="postError"
            :candidates="candidates"
            :principal="principal"
            @submit="post"
          />
          <label class="flex items-center gap-2 text-caption text-ink3">
            <input v-model="failNext" type="checkbox" />
            Fail the next post (kit only)
          </label>
        </template>
      </CommentList>

      <CommentList :comments="[]" :principals="principals" heading="Empty" :now="now">
        <template #composer>
          <CommentComposer :candidates="candidates" />
        </template>
      </CommentList>

      <CommentList
        v-for="s in listStates"
        :key="s"
        :state="s"
        :comments="[]"
        :principals="principals"
        :heading="`Comments, ${s}`"
      />

      <div class="flex flex-col gap-2">
        <span class="text-caption text-ink3">Composer, saving</span>
        <CommentComposer
          :model-value="savingDraft"
          state="saving"
          :candidates="candidates"
          :principal="principal"
        />
      </div>
      <div class="flex flex-col gap-2">
        <span class="text-caption text-ink3">Composer, error</span>
        <CommentComposer
          :model-value="failedDraft"
          error="Your comment was not posted. The server did not answer. Try again."
          :candidates="candidates"
          :principal="principal"
        />
      </div>
      <div class="flex flex-col gap-2">
        <span class="text-caption text-ink3">Composer, no permission (viewer)</span>
        <CommentComposer state="no-permission" :candidates="candidates" />
      </div>
    </div>
  </section>
</template>
