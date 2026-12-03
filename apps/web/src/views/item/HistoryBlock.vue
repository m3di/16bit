<script setup lang="ts">
import type { HubDescription, ItemValues, PrincipalRef, RevisionEntry } from '@16bit/core'
import { computed, nextTick, useId } from 'vue'
import {
  ActorChip,
  BaseButton,
  CommentItem,
  FormNotice,
  principalLookup,
  StateBlock,
  type CommentActor,
} from '../../ui/index.ts'
import type { Load } from '../home/useDashboard.ts'
import { useValueContext } from '../hub/context.ts'
import { formatTimestamp } from '../hub/values.ts'
import {
  changeAnchor,
  changesOf,
  evidenceLink,
  isCommentEntry,
  isEmpty,
  type CommentEntry,
} from './history.ts'
import HistoryValue from './HistoryValue.vue'
import type { HistoryList } from './useHistory.ts'

// "History": who changed the item, when, what, and why (D63), newest first. An `activity` block
// (D101) shows the same list with comments among the changes, each as CommentItem shows it.
const {
  list,
  hub,
  heading = 'History',
  headingLevel = 2,
  older,
  principals = [],
  emptyText = 'No changes recorded yet.',
} = defineProps<{
  list: Load<HistoryList>
  hub: HubDescription
  heading?: string
  /** The heading's element only, not its look: deeper in a root view's sections. */
  headingLevel?: 2 | 3 | 4
  /** Older entries exist though the list has no cursor (a block's data): offer them. */
  older?: boolean
  /** Names from the entries' response (D106), before the page's own. */
  principals?: readonly PrincipalRef[]
  emptyText?: string
}>()
defineEmits<{ retry: []; more: []; refresh: [] }>()

const ctx = useValueContext()
const headingId = useId()

const attributes = computed(() => new Map(hub.attributes.map((a) => [a.id, a])))
const seqs = computed(
  () =>
    new Set(
      list.state === 'ready'
        ? list.data.entries.flatMap((e) => (isCommentEntry(e) ? [] : [e.seq]))
        : [],
    ),
)

const verbs: Record<RevisionEntry['op'], string> = {
  create: 'created the item',
  update: 'changed',
  delete: 'deleted the item',
}

const named = computed(() => principalLookup(principals))
function actorOf(id: string): CommentActor {
  const own = named.value(id)
  if (own.kind !== 'unknown') return own
  const actor = ctx.actor(id)
  return actor.known ? { id, name: actor.name, kind: actor.kind } : { id, kind: 'unknown' }
}

type Row =
  | { kind: 'comment'; key: string; entry: CommentEntry }
  | {
      kind: 'revision'
      key: string
      entry: RevisionEntry
      changes: (ReturnType<typeof changesOf>[number] & {
        attribute: HubDescription['attributes'][number] | undefined
      })[]
      evidence: { url: string; link: ReturnType<typeof evidenceLink> }[]
    }

// Each entry with its changed fields (and their attributes) and its evidence links, worked out
// once per render rather than in the template.
const rows = computed((): Row[] => {
  if (list.state !== 'ready') return []
  const entries = list.data.entries
  return entries.map((entry, index): Row => {
    if (isCommentEntry(entry)) return { kind: 'comment', key: `c-${entry.comment.id}`, entry }
    return {
      kind: 'revision',
      key: String(entry.seq),
      entry,
      changes: changesOf(entries, index).map((change) => ({
        ...change,
        attribute: attributes.value.get(change.attributeId),
      })),
      evidence: (entry.cause?.evidence ?? []).map((url) => ({ url, link: evidenceLink(url) })),
    }
  })
})

const errorTitle = computed(() => {
  if (list.state !== 'error') return ''
  if (list.error.isNotFound) return 'This history is not available'
  return 'The history could not be loaded'
})

// The entry a "follows change N" link points at gets focus, so keyboard readers land on it too.
async function goTo(seq: number) {
  await nextTick()
  const target = document.getElementById(changeAnchor(seq))
  target?.scrollIntoView({ block: 'nearest' })
  target?.focus()
}

const showValue = (v: ItemValues[string] | undefined) => !isEmpty(v)
</script>

<template>
  <section :aria-labelledby="headingId" class="flex flex-col gap-2.5" data-history>
    <component :is="`h${String(headingLevel)}`" :id="headingId" class="m-0 text-body font-medium">
      {{ heading }}
    </component>
    <StateBlock v-if="list.state === 'loading'" state="loading" title="Loading history" :rows="3" />
    <!-- A hidden item answers 404 like a missing one (D45), so the text never says which. -->
    <StateBlock
      v-else-if="list.state === 'error' && list.error.isNotFound"
      state="not-found"
      :title="errorTitle"
      message="It may not exist, or it may not be shared with you."
    />
    <StateBlock
      v-else-if="list.state === 'error' && list.error.isNoPermission"
      state="no-permission"
      title="You do not have access to this history"
    />
    <StateBlock
      v-else-if="list.state === 'error'"
      state="error"
      :title="errorTitle"
      :message="list.error.message"
    >
      <template #action>
        <BaseButton size="sm" @click="$emit('retry')">Try again</BaseButton>
      </template>
    </StateBlock>
    <template v-else>
      <FormNotice v-if="list.data.refreshError" data-history-refresh-error>
        Newer changes could not be loaded. {{ list.data.refreshError.message }}
        <template #action>
          <BaseButton size="sm" variant="quiet" @click="$emit('refresh')">Try again</BaseButton>
        </template>
      </FormNotice>
      <p v-if="list.data.entries.length === 0" class="m-0 text-ink3" data-history-empty>
        {{ emptyText }}
      </p>
      <ol v-else class="m-0 flex list-none flex-col gap-4 p-0">
        <template v-for="row in rows" :key="row.key">
          <li
            v-if="row.kind === 'comment'"
            class="min-w-0"
            :data-history-comment="row.entry.comment.id"
          >
            <CommentItem :comment="row.entry.comment" :principal="actorOf" />
          </li>
          <li
            v-else
            :id="changeAnchor(row.entry.seq)"
            tabindex="-1"
            class="flex min-w-0 flex-col gap-1.5 rounded-control"
            :data-history-entry="row.entry.seq"
          >
            <div class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <ActorChip :actor="actorOf(row.entry.actor)" />
              <span class="text-ink2">{{ verbs[row.entry.op] }}</span>
              <time :datetime="row.entry.at" class="text-secondary text-ink3">{{
                formatTimestamp(row.entry.at)
              }}</time>
              <span class="font-mono text-secondary text-ink3">change {{ row.entry.seq }}</span>
            </div>

            <!-- The server could not read this revision's stored patch (issue 222): who and when stay. -->
            <p
              v-if="row.entry.patch === null"
              class="m-0 text-secondary text-ink3"
              data-history-unreadable
            >
              This change can't be shown
            </p>
            <ul
              v-else-if="row.changes.length > 0"
              class="m-0 flex list-none flex-col gap-1 p-0"
              :aria-label="`Fields changed in change ${String(row.entry.seq)}`"
            >
              <li
                v-for="change in row.changes"
                :key="change.attributeId"
                class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1"
                :data-history-change="change.attributeId"
              >
                <template v-if="change.attribute">
                  <span class="text-secondary text-ink3">{{ change.attribute.name }}</span>
                  <template v-if="change.before">
                    <span class="sr-only">from</span>
                    <span v-if="showValue(change.before.value)" class="min-w-0 text-ink3">
                      <HistoryValue
                        :attribute="change.attribute"
                        :value="change.before.value"
                        :label="`${change.attribute.name} before change ${String(row.entry.seq)}`"
                      />
                    </span>
                    <span v-else class="text-secondary text-ink3">empty</span>
                    <span aria-hidden="true" class="text-ink3">→</span>
                    <span class="sr-only">to</span>
                  </template>
                  <span v-if="showValue(change.after)" class="min-w-0">
                    <HistoryValue
                      :attribute="change.attribute"
                      :value="change.after"
                      :label="`${change.attribute.name} in change ${String(row.entry.seq)}`"
                    />
                  </span>
                  <span v-else class="text-secondary text-ink3">cleared</span>
                </template>
                <!-- Removed since: its name and values are no longer readable. -->
                <span v-else class="text-secondary text-ink3">A removed field</span>
              </li>
            </ul>

            <div
              v-if="row.entry.cause"
              class="flex min-w-0 flex-col gap-1 border-l border-line2 pl-3"
              data-history-cause
            >
              <p
                v-if="row.entry.cause.note"
                class="m-0 leading-long break-words whitespace-pre-line text-ink2"
                data-history-note
              >
                {{ row.entry.cause.note }}
              </p>
              <ul
                v-if="row.evidence.length > 0"
                class="m-0 flex list-none flex-col gap-1 p-0"
                :aria-label="`Evidence for change ${String(row.entry.seq)}`"
              >
                <li
                  v-for="({ url, link }, i) in row.evidence"
                  :key="i"
                  class="min-w-0 text-secondary"
                  data-history-evidence
                >
                  <a
                    v-if="link"
                    :href="link.href"
                    target="_blank"
                    rel="noopener noreferrer"
                    :title="link.href"
                    class="relative inline-block max-w-full truncate border-b border-line2 align-bottom text-ink no-underline hover:border-line3"
                    ><span>{{ link.host }}</span
                    ><span class="text-ink3">{{ link.rest }}</span
                    ><span class="sr-only"> (opens in a new tab)</span></a
                  >
                  <!-- Not http or https: text, so it can never run as a link. -->
                  <span v-else class="break-all text-ink2">{{ url }}</span>
                </li>
              </ul>
              <p
                v-if="row.entry.cause.causedBy !== undefined"
                class="m-0 text-secondary text-ink3"
                data-history-follows
              >
                Follows
                <a
                  v-if="seqs.has(row.entry.cause.causedBy)"
                  :href="`#${changeAnchor(row.entry.cause.causedBy)}`"
                  class="border-b border-line2 font-mono text-ink no-underline hover:border-line3"
                  @click.prevent="goTo(row.entry.cause.causedBy)"
                  >change {{ row.entry.cause.causedBy }}</a
                >
                <span v-else class="font-mono">change {{ row.entry.cause.causedBy }}</span>
              </p>
            </div>
          </li>
        </template>
      </ol>
      <FormNotice v-if="list.data.moreError" data-history-more-error>
        Older changes could not be loaded. {{ list.data.moreError.message }}
      </FormNotice>
      <div v-if="list.data.nextCursor || older">
        <BaseButton size="sm" :disabled="list.data.more" @click="$emit('more')">{{
          list.data.more ? 'Loading…' : 'Show older'
        }}</BaseButton>
      </div>
    </template>
  </section>
</template>
