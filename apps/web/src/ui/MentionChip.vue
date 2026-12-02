<script setup lang="ts">
import { shortId } from './actor.ts'
import { RICH_CLASSES as C } from './rich-text-classes.ts'
import type { Actor, UnknownActor } from './value-types.ts'

// A mention inside a comment (D97): the principal's current name in --ink with the link's
// hairline underline (DESIGN, Links; the task mockup's "Tomas"), and the "Agent" tag for an
// agent, as ActorChip has. It is not a link: there is no page for a principal. A principal the
// response does not name shows the first 8 characters of its ID in mono, never a made-up name.
// Inline, so it sits in running text.
const { principal } = defineProps<{ principal: Actor | UnknownActor }>()
</script>

<template>
  <span
    v-if="principal.kind === 'unknown'"
    :class="C.mentionUnknown"
    data-mention
    data-kind="unknown"
    :data-id="principal.id"
    >{{ shortId(principal.id) }}<span class="sr-only">, name not available</span></span
  >
  <span v-else :class="C.mention" data-mention :data-kind="principal.kind" :data-id="principal.id"
    >{{ principal.name
    }}<span v-if="principal.kind === 'agent'" :class="C.mentionAgent"> Agent</span></span
  >
</template>
