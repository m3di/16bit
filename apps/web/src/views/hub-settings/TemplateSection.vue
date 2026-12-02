<script setup lang="ts">
import type { HubDescription, QueryError } from '@16bit/core'
import { computed, ref } from 'vue'
import { BaseButton, FormNotice, SettingsSection } from '../../ui/index.ts'
import { errorLines } from '../home/hubTemplate.ts'
import { downloadJson, exportHubTemplate, type ExportTemplateResult } from './template.ts'

const {
  workspaceId,
  description,
  exportTemplate = (w: string, h: string, prefix: string) => exportHubTemplate(w, h, prefix),
  download = downloadJson,
} = defineProps<{
  workspaceId: string
  description: HubDescription
  /** Fetches the template. The API's by default. */
  exportTemplate?: (
    workspaceId: string,
    hubId: string,
    idPrefix: string,
  ) => Promise<ExportTemplateResult>
  /** Saves the file. A link download by default. */
  download?: (text: string, fileName: string) => void
}>()

const emit = defineEmits<{ status: [text: string, focus: boolean] }>()

const busy = ref(false)
const error = ref('')
const errors = ref<readonly QueryError[]>([])
const lines = computed(() => errorLines(errors.value))

async function run() {
  if (busy.value) return
  busy.value = true
  error.value = ''
  errors.value = []
  const hub = description.hub
  const result = await exportTemplate(workspaceId, hub.id, hub.idPrefix)
  busy.value = false
  if (!result.ok) {
    error.value = result.message
    errors.value = result.errors
    return
  }
  download(result.text, result.fileName)
  emit('status', `Exported ${hub.name} as ${result.fileName}.`, false)
}
</script>

<template>
  <SettingsSection title="Template" data-template-section>
    <div class="flex max-w-[560px] flex-col gap-3">
      <p class="m-0 text-ink2">
        Save this hub’s folders, attributes and root views as a JSON file, without items. Choose
        “From template” under New hub on the dashboard to start another hub set up the same way.
      </p>
      <FormNotice v-if="error" data-export-error>{{ error }}</FormNotice>
      <ul
        v-if="lines.length > 0"
        class="m-0 flex flex-col gap-1 pl-4 font-mono text-secondary break-words text-ink2"
        data-export-errors
      >
        <li v-for="(line, i) in lines" :key="i">{{ line }}</li>
      </ul>
      <div>
        <BaseButton :disabled="busy" data-export-template @click="run">{{
          busy ? 'Exporting…' : 'Export template'
        }}</BaseButton>
      </div>
    </div>
  </SettingsSection>
</template>
