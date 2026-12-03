<script setup lang="ts">
import type { BlockData, PrincipalRef } from '@16bit/core'
import { computed, ref } from 'vue'
import { BaseButton, FormNotice } from '../../../ui/index.ts'
import ItemComments from '../../item/ItemComments.vue'
import { useComments } from '../../item/useComments.ts'
import type { CommentHost } from '../host.ts'

// A `comments` block's list with the item page's writes (M6-08): ItemComments over
// useComments, on the store the view data fed. It shows the block's newest `limit` and any
// that came since; "Show older comments" reads the rest from the comments route.
const { host, itemId, data, composer, headingLevel } = defineProps<{
  host: CommentHost
  /** Fixed for this instance: the block keys it by item. */
  itemId: string
  data: Extract<BlockData, { kind: 'comments' }>
  composer: boolean
  headingLevel: 2 | 3 | 4
}>()

const expanded = ref(false)
const loadingMore = ref(false)
const moreError = ref('')
const since = computed(() => (expanded.value || !data.more ? 0 : (data.comments[0]?.seq ?? 0)))

const comments = useComments(host.workspaceId, itemId, {
  store: host.store,
  fetchFn: host.fetchFn,
  hubId: host.hubId,
  remember: host.remember,
  isNamed: host.isNamed,
  name: host.name,
  me: () => host.access()?.me ?? null,
  loaded: true,
  since: () => since.value,
  // Until expanded, the view data's refetch brings names and missed comments.
  reread: () => expanded.value,
})

async function showMore() {
  loadingMore.value = true
  moreError.value = ''
  const error = await comments.load()
  loadingMore.value = false
  if (error) moreError.value = `Older comments could not be loaded. ${error.message}`
  else expanded.value = true
}

// The block's own names first: the page's may not have them yet.
const principals = computed((): PrincipalRef[] => {
  const out = new Map(host.principals().map((p) => [p.id, p]))
  for (const p of data.principals) out.set(p.id, p)
  return [...out.values()]
})
</script>

<template>
  <ItemComments
    :comments="comments"
    :access="host.access()"
    :principals="principals"
    :candidates="host.candidates()"
    :heading-level="headingLevel"
    :hide-composer="!composer"
  >
    <template v-if="data.more && !expanded" #more>
      <div class="flex flex-col gap-2" data-comments-more>
        <FormNotice v-if="moreError">{{ moreError }}</FormNotice>
        <div>
          <BaseButton size="sm" :disabled="loadingMore" @click="showMore">{{
            loadingMore ? 'Loading…' : 'Show older comments'
          }}</BaseButton>
        </div>
      </div>
    </template>
  </ItemComments>
</template>
