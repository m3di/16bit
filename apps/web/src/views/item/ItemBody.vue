<script setup lang="ts">
import {
  validateItemValues,
  type FolderAttributeDefinition,
  type HubDescription,
  type Item,
  type ItemValues,
} from '@16bit/core'
import { computed, ref, useId, useTemplateRef } from 'vue'
import { RouterLink } from 'vue-router'
import { BaseButton, FormNotice } from '../../ui/index.ts'
import type { Load } from '../home/useDashboard.ts'
import ActorValue from '../hub/ActorValue.vue'
import { nameFor, useOptionalValueContext } from '../hub/context.ts'
import FieldEditor from '../hub/FieldEditor.vue'
import { displayId } from '../hub/relations.ts'
import { formatTimestamp } from '../hub/values.ts'
import BacklinksBlock from './BacklinksBlock.vue'
import ExternalKeyDetail from './ExternalKeyDetail.vue'
import HistoryBlock from './HistoryBlock.vue'
import { itemTitle } from '../hub/relations.ts'
import { folderLink, itemFolder } from './item-page.ts'
import type { BacklinkList } from './useBacklinks.ts'
import type { HistoryList } from './useHistory.ts'

// One item on its own page, after the task mockup (Q9, D101): the trail and title, the hub's
// description attribute as the long-form Description, then the comments (the `comments` slot).
// Beside them, Details holds the folder's other attributes as editors and the item's own facts,
// then the items that link here and the history.
const {
  workspaceId,
  item,
  hub,
  columns,
  backlinks,
  history,
  readOnly,
  saving,
  notice = null,
  refusedValue = () => null,
  savingField = () => false,
} = defineProps<{
  workspaceId: string
  item: Item
  hub: HubDescription
  /** The attributes of the item's folder, in position order. */
  columns: readonly FolderAttributeDefinition[]
  backlinks: Load<BacklinkList>
  history: Load<HistoryList>
  /** The reader's hub role does not let them change items, or the server refused a write. */
  readOnly: boolean
  /** An edit is on its way to the server. */
  saving: boolean
  /** The last write that failed, until dismissed. */
  notice?: string | null
  /** The reader's value for a field that a 409 refused, and who changed it (D60). */
  refusedValue?: (attributeId: string) => { value: ItemValues[string]; by: string } | null
  /** The reader's own save of this field is pending. */
  savingField?: (attributeId: string) => boolean
}>()

const emit = defineEmits<{
  /** `basedOn`: the version the edit started from (D60). */
  save: [values: ItemValues, basedOn: number | null]
  dismissRefused: [attributeId: string]
  delete: []
  dismiss: []
  retryBacklinks: []
  moreBacklinks: []
  retryHistory: []
  moreHistory: []
  refreshHistory: []
}>()

defineSlots<{
  /** The Comments section, under the description. */
  comments?: () => unknown
}>()

const descriptionId = useId()
const detailsId = useId()
const title = computed(() => itemTitle(item, hub))
const label = computed(() => displayId(hub, item))
const folder = computed(() => itemFolder(hub, item))

// The hub's description attribute (D101) shows as the Description when the item's folder has
// it, and not again among the fields. Without one, rich text attributes stay fields.
const description = computed(() => {
  const id = hub.hub.descriptionAttributeId
  if (!id) return null
  return columns.find((c) => c.attribute.id === id && c.attribute.type === 'rich_text') ?? null
})
// Named "Description" too, the editor is named by the heading alone: the region and the editor
// share one name, read once (BLD-57). Named otherwise ("Notes"), it keeps its own hidden name.
const descriptionNamedByHeading = computed(
  () => description.value?.attribute.name.trim().toLowerCase() === 'description',
)
const fields = computed(() =>
  description.value ? columns.filter((c) => c !== description.value) : columns,
)

// The page moves focus here when the Delete button it came from is gone (a refused delete).
const readOnlyNote = useTemplateRef<HTMLElement>('readOnlyNote')
defineExpose({ focusReadOnly: () => readOnlyNote.value?.focus() })

const errors = ref<Record<string, string>>({})

// Checked here first with the same rules as the server, so a value it would refuse is not sent.
const context = useOptionalValueContext()
const changedBy = computed(() => nameFor(context, item.updatedBy))
const refusedFor = (attributeId: string) => {
  const refused = refusedValue(attributeId)
  return refused ? { value: refused.value, by: nameFor(context, refused.by) } : null
}

function commitDescription(value: ItemValues[string], basedOn: number | null) {
  if (description.value) commit(description.value.attribute.id, value, basedOn)
}
function dismissDescription() {
  if (description.value) emit('dismissRefused', description.value.attribute.id)
}

function commit(attributeId: string, value: ItemValues[string], basedOn: number | null) {
  if (readOnly) return
  const result = validateItemValues(columns, { [attributeId]: value }, { partial: true })
  if (!result.ok) {
    errors.value = { ...errors.value, [attributeId]: result.errors[0]?.message ?? 'Invalid' }
    return
  }
  errors.value = Object.fromEntries(Object.entries(errors.value).filter(([k]) => k !== attributeId))
  emit('save', result.values, basedOn)
}
</script>

<template>
  <div class="flex min-w-0 flex-[3_1_440px] flex-col gap-6">
    <div class="flex flex-wrap items-start justify-between gap-3">
      <div class="flex min-w-0 flex-col gap-1.5">
        <nav aria-label="Breadcrumb" class="text-secondary text-ink3">
          <ol class="m-0 flex list-none flex-wrap items-baseline gap-x-1.5 p-0">
            <li>
              <RouterLink
                :to="{ name: 'hub', params: { workspaceId, hubId: hub.hub.id } }"
                class="text-ink3 no-underline hover:text-ink"
                >{{ hub.hub.name }}</RouterLink
              >
            </li>
            <li v-if="folder && folder.id !== hub.hub.id" class="flex items-baseline gap-x-1.5">
              <span aria-hidden="true">/</span>
              <RouterLink
                :to="folderLink(workspaceId, item, hub.hub.opensOnFolderId)"
                class="text-ink3 no-underline hover:text-ink"
                >{{ folder.name }}</RouterLink
              >
            </li>
            <li v-if="title" class="flex items-baseline gap-x-1.5">
              <span aria-hidden="true">/</span>
              <span class="font-mono" aria-current="page" data-display-id>{{ label }}</span>
            </li>
          </ol>
        </nav>
        <!-- Without a title (D50) the item is known by its mono ID. -->
        <h1
          v-if="title"
          class="m-0 font-display text-page-title font-medium tracking-[-0.01em] break-words"
        >
          {{ title }}
        </h1>
        <h1 v-else class="m-0 font-mono text-page-title font-normal" data-display-id>
          {{ label }}
        </h1>
      </div>
      <p
        v-if="readOnly"
        ref="readOnlyNote"
        tabindex="-1"
        class="m-0 text-secondary text-ink3"
        data-read-only
      >
        You can view this item but not change it.
      </p>
      <BaseButton v-else danger data-delete-item @click="emit('delete')">Delete item</BaseButton>
    </div>

    <FormNotice v-if="notice" data-notice>
      {{ notice }}
      <template #action>
        <BaseButton size="sm" variant="quiet" @click="emit('dismiss')">Dismiss</BaseButton>
      </template>
    </FormNotice>

    <section
      v-if="description"
      :aria-labelledby="descriptionId"
      class="flex max-w-[620px] flex-col gap-3"
      data-description
    >
      <h2 :id="descriptionId" class="m-0 text-body font-medium">Description</h2>
      <FieldEditor
        :attribute="description.attribute"
        label-hidden
        :labelled-by="descriptionNamedByHeading ? descriptionId : ''"
        :value="item.values[description.attribute.id]"
        :required="description.required"
        :error="errors[description.attribute.id]"
        :read-only="readOnly"
        :item-id="item.id"
        :version="item.version"
        :changed-by="changedBy"
        :refused="refusedFor(description.attribute.id)"
        :saving="savingField(description.attribute.id)"
        @commit="commitDescription"
        @dismiss-refused="dismissDescription"
      />
    </section>

    <slot name="comments" />
  </div>

  <aside aria-label="Details" class="flex min-w-0 flex-[2_1_280px] flex-col gap-6">
    <section :aria-labelledby="detailsId" class="flex flex-col gap-3" data-details>
      <div class="flex flex-wrap items-baseline justify-between gap-2">
        <h2 :id="detailsId" class="m-0 text-body font-medium">Details</h2>
        <p class="m-0 text-secondary text-ink3" role="status">{{ saving ? 'Saving…' : '' }}</p>
      </div>
      <FieldEditor
        v-for="{ attribute, required } in fields"
        :key="attribute.id"
        :attribute="attribute"
        :value="item.values[attribute.id]"
        :required="required"
        :error="errors[attribute.id]"
        :read-only="readOnly"
        :item-id="item.id"
        :version="item.version"
        :changed-by="changedBy"
        :refused="refusedFor(attribute.id)"
        :saving="savingField(attribute.id)"
        @commit="(value, basedOn) => commit(attribute.id, value, basedOn)"
        @dismiss-refused="emit('dismissRefused', attribute.id)"
      />
      <p v-if="fields.length === 0" class="m-0 text-ink2">
        {{
          description
            ? 'This folder has no fields besides the description.'
            : 'This folder has no fields yet.'
        }}
      </p>
      <dl class="m-0 grid grid-cols-[84px_minmax(0,1fr)] gap-x-3 gap-y-2">
        <dt class="text-ink3">ID</dt>
        <dd class="m-0 font-mono text-secondary">{{ label }}</dd>
        <ExternalKeyDetail v-if="item.externalKey !== undefined" :value="item.externalKey" />
        <dt class="text-ink3">Version</dt>
        <dd class="m-0 font-mono text-secondary" data-item-version>{{ item.version }}</dd>
        <dt class="text-ink3">Updated</dt>
        <dd class="m-0">
          <time :datetime="item.updatedAt">{{ formatTimestamp(item.updatedAt) }}</time>
        </dd>
        <dt class="text-ink3">Updated by</dt>
        <dd class="m-0 min-w-0"><ActorValue :ids="[item.updatedBy]" label="Updated by" /></dd>
      </dl>
    </section>
    <BacklinksBlock
      :list="backlinks"
      @retry="emit('retryBacklinks')"
      @more="emit('moreBacklinks')"
    />
    <HistoryBlock
      :list="history"
      :hub="hub"
      @retry="emit('retryHistory')"
      @more="emit('moreHistory')"
      @refresh="emit('refreshHistory')"
    />
  </aside>
</template>
