<script setup lang="ts">
import { can, type HubDescription, type Subject } from '@16bit/core'
import { computed, ref } from 'vue'
import { BaseButton, FormNotice, SettingsSection } from '../../ui/index.ts'
import { countsText, downloadBlob, exportHub, type ExportHubResult } from './hubExport.ts'

// "Export hub" (issue 214, D110): the whole hub as one NDJSON file. Hub admins only.

const {
  workspaceId,
  viewer,
  description,
  exportFile = (w: string, h: string, prefix: string) => exportHub(w, h, prefix),
  download = downloadBlob,
} = defineProps<{
  workspaceId: string
  viewer: Subject | null
  description: HubDescription
  /** Fetches the export. The API's by default. */
  exportFile?: (workspaceId: string, hubId: string, idPrefix: string) => Promise<ExportHubResult>
  /** Saves the file. A link download by default. */
  download?: (file: Blob, fileName: string) => void
}>()

const emit = defineEmits<{ status: [text: string, focus: boolean] }>()

const exports = computed(
  () => !!viewer && can(viewer, 'hub.export', { hubGrant: description.hubRole }) === 'allow',
)

const busy = ref(false)
const error = ref('')

async function run() {
  if (busy.value) return
  busy.value = true
  error.value = ''
  const hub = description.hub
  const result = await exportFile(workspaceId, hub.id, hub.idPrefix)
  busy.value = false
  if (!result.ok) {
    error.value = result.message
    return
  }
  download(result.file, result.fileName)
  emit('status', `Exported ${hub.name} as ${result.fileName}: ${countsText(result.counts)}.`, false)
}
</script>

<template>
  <SettingsSection title="Export" data-export-section>
    <div class="flex max-w-[560px] flex-col gap-3">
      <p class="m-0 text-ink2">
        Save the whole hub as one file: folders, attributes and root views, every item with its
        history, links and comments. It is newline-delimited JSON, for your own records or another
        tool; it cannot be imported back.
      </p>
      <p v-if="!exports" class="m-0 text-secondary text-ink3" data-export-hidden>
        Only hub admins can export the whole hub.
      </p>
      <template v-else>
        <FormNotice v-if="error" data-export-hub-error>{{ error }}</FormNotice>
        <div>
          <BaseButton
            :disabled="busy"
            :aria-busy="busy ? 'true' : undefined"
            data-export-hub
            @click="run"
            >{{ busy ? 'Exporting…' : 'Export hub' }}</BaseButton
          >
        </div>
      </template>
    </div>
  </SettingsSection>
</template>
