<script setup lang="ts">
import type { Block } from '@16bit/core'
import { computed, shallowRef, watch } from 'vue'
import type { ApiRequestError } from '../../../api/client.ts'
import type { Load } from '../../home/useDashboard.ts'
import HistoryBlock from '../../item/HistoryBlock.vue'
import { entrySeq } from '../../item/history.ts'
import { useHistory, type HistoryList } from '../../item/useHistory.ts'
import type { BlockLoad } from '../useRootView.ts'
import EntryBlockState from './EntryBlockState.vue'
import { entryHeadingLevel, useEntryBlock } from './entry-blocks.ts'

// The `activity` block (D101): one item's newest changes and comments, newest first, as the
// item page's History shows them. "Show older" reads the activity route from the start, then
// pages through it; the block's data has no cursor to go on from.
const {
  block,
  load = null,
  level,
} = defineProps<{
  block: Block
  load?: BlockLoad | null
  level: number
}>()

const config = computed(() => (block.type === 'activity' ? block.config : null))
const b = useEntryBlock(
  () => block,
  () => load,
  'activity',
)
const headingLevel = computed(() => entryHeadingLevel(level))
const changesOnly = computed(() => {
  const include = config.value?.include ?? []
  return include.length === 1 && include[0] === 'revisions'
})
const heading = computed(() => (changesOnly.value ? 'History' : 'Activity'))
const emptyText = computed(() =>
  changesOnly.value ? 'No changes recorded yet.' : 'No activity yet.',
)

// ---- older entries, once asked for

type History = ReturnType<typeof useHistory>
const older = shallowRef<{ itemId: string; history: History } | null>(null)
const olderLoading = shallowRef(false)
const olderError = shallowRef<ApiRequestError | null>(null)
const olderShown = computed(() => {
  const o = older.value
  return o && o.itemId === b.item.value?.id ? o.history : null
})

async function more() {
  const host = b.host.comments
  const item = b.item.value
  const c = config.value
  if (olderShown.value) {
    await olderShown.value.loadMore()
    return
  }
  if (!host || !item || !c || olderLoading.value) return
  const history = useHistory(host.workspaceId, item.id, host.fetchFn, () => null, host.remember, [
    ...c.include,
  ])
  olderLoading.value = true
  olderError.value = null
  await history.load()
  const read = history.list.value
  // The first page may hold no more than the block already shows (its `limit` is the page's
  // size): read on once, so one click always shows something older when there is some.
  const shown = b.data.value?.entries ?? []
  const oldest = shown.at(-1)
  if (read.state === 'ready' && read.data.nextCursor && oldest) {
    const before = entrySeq(oldest)
    if (!read.data.entries.some((e) => entrySeq(e) < before)) await history.loadMore()
  }
  olderLoading.value = false
  const after = history.list.value
  if (after.state === 'ready' && !after.data.moreError) {
    older.value = { itemId: item.id, history }
  } else if (after.state === 'ready') {
    olderError.value = after.data.moreError
  } else if (after.state === 'error') olderError.value = after.error
}

// New activity while older entries are shown: the newest are read again on top of them.
watch(
  () => b.data.value,
  () => {
    if (olderShown.value) void olderShown.value.refresh()
  },
)

const list = computed((): Load<HistoryList> => {
  if (olderShown.value) return olderShown.value.list.value
  return {
    state: 'ready',
    data: {
      entries: b.data.value?.entries ?? [],
      nextCursor: null,
      more: olderLoading.value,
      moreError: olderError.value,
      refreshError: null,
    },
  }
})
const offerOlder = computed(() => !olderShown.value && !!b.data.value?.more && !!b.host.comments)
const description = computed(() => b.description())
</script>

<template>
  <div :data-view-block="block.id" data-block="activity" :data-block-state="b.state.value">
    <HistoryBlock
      v-if="b.state.value === 'ready' && b.item.value && b.data.value && description"
      :list="list"
      :hub="description"
      :heading="heading"
      :heading-level="headingLevel"
      :empty-text="emptyText"
      :older="offerOlder"
      :principals="b.data.value.principals"
      @more="more"
      @refresh="olderShown?.refresh()"
      @retry="olderShown?.load()"
    />
    <EntryBlockState v-else :heading="heading" :level="headingLevel" :state="b.state.value" />
  </div>
</template>
