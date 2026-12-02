<script setup lang="ts">
import { useId } from 'vue'
import { ATTRIBUTE_TYPE_INFO } from '../../ui/index.ts'
import type { TemplatePreview } from './hubTemplate.ts'

// What a template file gives the new hub, before it is created: its folders as a tree and its
// attributes with their types. Long lists scroll inside the box; the box is a tab stop so the
// keyboard can scroll it.

const { preview } = defineProps<{ preview: TemplatePreview }>()

const headingId = useId()
const plural = (n: number, one: string, many: string) => `${String(n)} ${n === 1 ? one : many}`
</script>

<template>
  <section
    :aria-labelledby="headingId"
    class="flex flex-col gap-2 border-t border-line pt-3"
    data-template-preview
  >
    <h3 :id="headingId" class="m-0 text-body font-medium">What the hub starts with</h3>
    <p class="m-0 text-secondary text-ink2" data-template-summary>
      {{ plural(preview.folders.length, 'folder', 'folders') }},
      {{ plural(preview.attributes.length, 'attribute', 'attributes') }} and
      {{ plural(preview.views, 'root view', 'root views') }}. No items.
    </p>
    <div
      class="grid max-h-60 grid-cols-[repeat(auto-fit,minmax(160px,1fr))] gap-4 overflow-auto rounded-control"
      tabindex="0"
      role="group"
      aria-label="Folders and attributes in the template"
    >
      <div class="flex min-w-0 flex-col gap-1">
        <h4 class="m-0 text-secondary font-medium text-ink3">Folders</h4>
        <p v-if="preview.folders.length === 0" class="m-0 text-secondary text-ink3">
          None: items go in the hub itself.
        </p>
        <ul v-else class="m-0 flex list-none flex-col gap-1 p-0" data-template-folders>
          <li
            v-for="f in preview.folders"
            :key="f.id"
            class="min-w-0 break-words"
            :style="{ paddingLeft: `${String(f.depth * 12)}px` }"
          >
            {{ f.name }}
            <span v-if="f.viewsOnly" class="text-secondary text-ink3">views only</span>
          </li>
        </ul>
      </div>
      <div class="flex min-w-0 flex-col gap-1">
        <h4 class="m-0 text-secondary font-medium text-ink3">Attributes</h4>
        <p v-if="preview.attributes.length === 0" class="m-0 text-secondary text-ink3">None.</p>
        <ul v-else class="m-0 flex list-none flex-col gap-1 p-0" data-template-attributes>
          <li v-for="a in preview.attributes" :key="a.id" class="min-w-0 break-words">
            {{ a.name }}
            <span class="text-secondary text-ink3">{{ ATTRIBUTE_TYPE_INFO[a.type].label }}</span>
          </li>
        </ul>
      </div>
    </div>
  </section>
</template>
