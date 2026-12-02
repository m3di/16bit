<script setup lang="ts">
import type {
  CreateHub,
  HubListEntry,
  ImportHubTemplate,
  PaletteColor,
  QueryError,
} from '@16bit/core'
import { computed, nextTick, ref, useId, useTemplateRef, watch } from 'vue'
import {
  BaseButton,
  BaseDialog,
  BaseInput,
  FormNotice,
  PALETTE_COLORS,
  PalettePicker,
  TabList,
} from '../../ui/index.ts'
import {
  PREFIX_HINT,
  hubRequest,
  nextHubColor,
  suggestPrefix,
  type CreateHubResult,
  type HubDraftErrors,
} from './newHub.ts'
import {
  errorLines,
  readTemplateFile,
  type TemplatePreview as TemplatePreviewData,
  type TemplateRead,
} from './hubTemplate.ts'
import TemplatePreview from './TemplatePreview.vue'

const open = defineModel<boolean>('open', { default: false })

const {
  workspaceName,
  usedColors = [],
  create,
  importTemplate = null,
} = defineProps<{
  workspaceName: string
  /** Colours the workspace's hubs already use: the first free one is chosen to start. */
  usedColors?: readonly PaletteColor[]
  /** Sends the create. The dialog stays open, with the reason, when it is refused. */
  create: (body: CreateHub) => Promise<CreateHubResult>
  /** Sends an import from a template file (D71). Without it, only a blank hub is offered. */
  importTemplate?: ((body: ImportHubTemplate) => Promise<CreateHubResult>) | null
}>()

const emit = defineEmits<{ created: [hub: Extract<HubListEntry, { access: 'granted' }>] }>()

const formId = useId()
const form = useTemplateRef<HTMLFormElement>('form')
const name = ref('')
const idPrefix = ref('')
/** The reader typed a prefix of their own: it no longer follows the name. */
const prefixEdited = ref(false)
const color = ref<PaletteColor | null>(null)
const errors = ref<HubDraftErrors>({})
const error = ref('')
/** What the server found in a refused template (422 `invalid_template`), under `error`. */
const errorList = ref<readonly QueryError[]>([])
const listedErrors = computed(() => errorLines(errorList.value))
const busy = ref(false)

// Blank, or from a template file (D71). Name, prefix and colour are the same fields in both: a
// template fills them in with what it was exported as, and the reader may change them.
type Start = 'blank' | 'template'
const start = ref<Start>('blank')
const startTabs: readonly { key: Start; label: string }[] = [
  { key: 'blank', label: 'Blank' },
  { key: 'template', label: 'From template' },
]
const fromTemplate = computed(() => !!importTemplate && start.value === 'template')
const template = ref<TemplateRead | null>(null)
const reading = ref(false)
const fileError = ref('')
const fileId = useId()
const fileHintId = `${fileId}-hint`
const fileErrorId = `${fileId}-error`
const templateErrors = computed(() =>
  template.value && !template.value.ok ? errorLines(template.value.errors) : [],
)
/** The fields show for a blank hub, and for a template once one has been read. */
const showFields = computed(() => !fromTemplate.value || template.value?.ok === true)

function resetFields() {
  name.value = ''
  idPrefix.value = ''
  prefixEdited.value = false
  color.value = nextHubColor(usedColors, PALETTE_COLORS)
  errors.value = {}
}

// The template's own name, prefix and colour to start from. The prefix is kept as exported, not
// one that follows the name; a hub of the workspace may have it already (409, D56).
function fillFrom(preview: TemplatePreviewData) {
  prefixEdited.value = true
  name.value = preview.name
  idPrefix.value = preview.idPrefix
  color.value = preview.color
  errors.value = {}
}

watch(
  open,
  (isOpen) => {
    if (!isOpen) return
    resetFields()
    error.value = ''
    errorList.value = []
    start.value = 'blank'
    template.value = null
    fileError.value = ''
  },
  { immediate: true },
)

// Blank starts empty, with the prefix following the name again; From template shows the read
// template's values again. A refusal belongs to the way it was sent.
watch(start, (next) => {
  error.value = ''
  errorList.value = []
  const read = template.value
  if (next === 'blank') resetFields()
  else if (read?.ok) fillFrom(read.preview)
})

watch(name, (next) => {
  if (prefixEdited.value) return
  const suggested = suggestPrefix(next)
  if (suggested === idPrefix.value) return
  idPrefix.value = suggested
  // A refusal of the old prefix (prefix_taken) no longer applies.
  delete errors.value.idPrefix
})

// Shown in capitals as typed: the prefix is permanent, so the field shows what is stored.
function onPrefix(value: string) {
  idPrefix.value = value.toUpperCase()
  // A refusal of the old prefix (prefix_taken) no longer applies.
  delete errors.value.idPrefix
  // Clearing the field hands it back to the name.
  prefixEdited.value = value.trim() !== ''
}

async function onFile(event: Event) {
  const file = (event.target as HTMLInputElement | null)?.files?.[0]
  template.value = null
  fileError.value = ''
  error.value = ''
  errorList.value = []
  if (!file) return
  reading.value = true
  const read = await readTemplateFile(file)
  reading.value = false
  template.value = read
  if (read.ok) fillFrom(read.preview)
}

async function submit() {
  if (busy.value || reading.value) return
  const chosen = template.value
  if (fromTemplate.value && !chosen?.ok) {
    // A file that was read and refused already says why, next to the file field.
    if (!chosen) {
      fileError.value = 'Choose a template file.'
      await nextTick()
      form.value?.querySelector<HTMLInputElement>('[data-template-file]')?.focus()
    }
    return
  }
  const request = hubRequest({ name: name.value, idPrefix: idPrefix.value, color: color.value })
  if (!request.ok) {
    errors.value = request.errors
    // The picker has no error line of its own; a colour is chosen from the start anyway.
    error.value = request.errors.color ?? ''
    return
  }
  errors.value = {}
  error.value = ''
  errorList.value = []
  busy.value = true
  const result =
    fromTemplate.value && importTemplate && chosen?.ok
      ? await importTemplate({ template: chosen.template, ...request.body })
      : await create(request.body)
  busy.value = false
  if (!result.ok) {
    if (!result.field) {
      error.value = result.message
      errorList.value = result.errors ?? []
      return
    }
    errors.value = { [result.field]: result.message }
    // "Create hub" was disabled while busy, so focus is lost: move it to the field, whose
    // description now carries the error, so a screen reader announces it.
    await nextTick()
    form.value?.querySelector<HTMLInputElement>('[data-hub-prefix]')?.focus()
    return
  }
  open.value = false
  emit('created', result.hub)
}
</script>

<template>
  <BaseDialog
    v-model:open="open"
    title="New hub"
    :description="`In ${workspaceName}. You become its hub admin.`"
    :persistent="busy"
  >
    <form
      :id="formId"
      ref="form"
      class="flex flex-col gap-4"
      novalidate
      data-new-hub
      @submit.prevent="submit"
    >
      <TabList v-if="importTemplate" v-model="start" label="Start from" :tabs="startTabs">
        <template #default="{ tab }">
          <p v-if="tab === 'blank'" class="m-0 text-secondary text-ink2">
            An empty hub. Add folders and attributes in its settings.
          </p>
          <div v-else class="flex flex-col gap-3" data-template-start>
            <div class="flex flex-col gap-1">
              <label :for="fileId" class="text-secondary text-ink3">Template file</label>
              <!-- A native file input: no shared component yet (asked of design-system, issue 212). -->
              <input
                :id="fileId"
                type="file"
                accept=".json,application/json"
                :disabled="busy"
                :aria-invalid="fileError ? 'true' : undefined"
                :aria-describedby="fileError ? `${fileHintId} ${fileErrorId}` : fileHintId"
                :class="[
                  'box-border w-full min-w-0 text-secondary text-ink2',
                  'file:mr-3 file:min-h-8 file:cursor-pointer file:rounded-control file:border file:border-solid file:bg-bg file:px-3 file:font-[inherit] file:text-body file:text-ink hover:file:bg-selected',
                  'disabled:cursor-not-allowed disabled:file:text-ink3',
                  fileError ? 'file:border-danger' : 'file:border-line2',
                ]"
                data-template-file
                @change="onFile"
              />
              <span :id="fileHintId" class="text-secondary text-ink3"
                >A file saved with “Export template” in a hub’s settings. It holds no items.</span
              >
              <span v-if="fileError" :id="fileErrorId" class="text-secondary text-danger">{{
                fileError
              }}</span>
            </div>
            <p v-if="reading" class="m-0 text-secondary text-ink3" role="status">
              Reading the file…
            </p>
            <template v-else-if="template && !template.ok">
              <FormNotice data-template-error>{{ template.message }}</FormNotice>
              <ul
                v-if="templateErrors.length > 0"
                class="m-0 flex flex-col gap-1 pl-4 font-mono text-secondary break-words text-ink2"
                data-template-errors
              >
                <li v-for="(line, i) in templateErrors" :key="i">{{ line }}</li>
              </ul>
            </template>
            <TemplatePreview v-else-if="template" :preview="template.preview" />
          </div>
        </template>
      </TabList>
      <template v-if="showFields">
        <BaseInput
          v-model="name"
          label="Name"
          :error="errors.name"
          :disabled="busy"
          maxlength="200"
          autofocus
          data-hub-name
        />
        <BaseInput
          :model-value="idPrefix"
          label="ID prefix"
          :hint="PREFIX_HINT"
          :error="errors.idPrefix"
          :disabled="busy"
          mono
          maxlength="10"
          autocapitalize="characters"
          spellcheck="false"
          data-hub-prefix
          @update:model-value="onPrefix"
        />
        <PalettePicker v-model="color" label="Colour" :disabled="busy" />
      </template>
      <FormNotice v-if="error" data-new-hub-error>{{ error }}</FormNotice>
      <ul
        v-if="listedErrors.length > 0"
        class="m-0 flex flex-col gap-1 pl-4 font-mono text-secondary break-words text-ink2"
        data-new-hub-errors
      >
        <li v-for="(line, i) in listedErrors" :key="i">{{ line }}</li>
      </ul>
    </form>
    <template #footer>
      <BaseButton :disabled="busy" @click="open = false">Cancel</BaseButton>
      <BaseButton variant="primary" type="submit" :form="formId" :disabled="busy">{{
        busy ? 'Creating…' : 'Create hub'
      }}</BaseButton>
    </template>
  </BaseDialog>
</template>
