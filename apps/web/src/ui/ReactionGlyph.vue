<script setup lang="ts">
import type { ReactionKind } from '@16bit/core'
import { paletteVar } from './palette.ts'

// The reaction kinds' pixel icons from the task mockup, on a 5 by 5 grid: a tick for "Agree"
// in the palette's green and two eyes for "Seen" in its blue. Palette base colours are at
// least 3:1 on the page in both themes. Decorative: the pill's name says the kind.
const { kind, size = 10 } = defineProps<{ kind: ReactionKind; size?: number }>()

const GLYPHS: Record<ReactionKind, { d: string; color: 'green' | 'blue' }> = {
  agree: { d: 'M0 2h1v1h-1zM1 3h1v1h-1zM2 2h1v1h-1zM3 1h1v1h-1zM4 0h1v1h-1z', color: 'green' },
  seen: { d: 'M0 1h2v2h-2zM3 1h2v2h-2z', color: 'blue' },
}
</script>

<template>
  <svg
    :width="size"
    :height="size"
    viewBox="0 0 5 5"
    shape-rendering="crispEdges"
    focusable="false"
    aria-hidden="true"
    class="shrink-0"
    :data-glyph="kind"
  >
    <path :d="GLYPHS[kind].d" :style="{ fill: paletteVar(GLYPHS[kind].color) }" />
  </svg>
</template>
