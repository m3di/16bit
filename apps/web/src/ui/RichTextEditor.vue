<script setup lang="ts">
import { Extension, mergeAttributes, type AnyExtension } from '@tiptap/core'
import Bold from '@tiptap/extension-bold'
import Code from '@tiptap/extension-code'
import CodeBlock from '@tiptap/extension-code-block'
import Document from '@tiptap/extension-document'
import HardBreak from '@tiptap/extension-hard-break'
import Heading from '@tiptap/extension-heading'
import Italic from '@tiptap/extension-italic'
import Link from '@tiptap/extension-link'
import { BulletList, ListItem, ListKeymap, OrderedList } from '@tiptap/extension-list'
import Mention from '@tiptap/extension-mention'
import Paragraph from '@tiptap/extension-paragraph'
import Text from '@tiptap/extension-text'
import { Placeholder, UndoRedo } from '@tiptap/extensions'
import type { SuggestionProps } from '@tiptap/suggestion'
import { EditorContent, useEditor } from '@tiptap/vue-3'
import {
  computed,
  nextTick,
  onBeforeUnmount,
  reactive,
  ref,
  useId,
  useTemplateRef,
  watch,
} from 'vue'
import ActorChip from './ActorChip.vue'
import { shortId } from './actor.ts'
import { mentionOptions, pickerKey, type MentionOption } from './comments.ts'
import PixelAvatar from './PixelAvatar.vue'
import { HEADING_LEVELS, normalizeRichText, safeHref, type RichDoc } from './rich-text.ts'
import { editorLinkAttributes, RICH_CLASSES as C } from './rich-text-classes.ts'
import RichTextView from './RichTextView.vue'
import { rovingIndex } from './roving.ts'
import type { Actor, UnknownActor } from './value-types.ts'
import ValueState from './ValueState.vue'

const model = defineModel<unknown>()

const {
  label,
  hint = '',
  error = '',
  placeholder = '',
  state = 'ready',
  mentionCandidates = null,
  principal = (id: string): UnknownActor => ({ id, kind: 'unknown' }),
  hideToolbar,
  disabled,
  submitShortcut,
  labelHidden,
  labelledBy = '',
} = defineProps<{
  label: string
  /** The label is read but not shown, where a heading already names the editor. */
  labelHidden?: boolean
  /**
   * The ID of a heading that names the editor with the same words as `label`, which is then not
   * rendered at all, so a screen reader does not hear the name twice (BLD-57). `label` still
   * names the toolbar, the mention list and the loading state. Read-only, the document is not a
   * second named region inside the heading's. When both are set, `labelledBy` wins over
   * `labelHidden`.
   */
  labelledBy?: string
  hint?: string
  /** Shown under the editor. Marks it invalid. */
  error?: string
  /** Shown while the document is empty: the editor's empty state. */
  placeholder?: string
  /**
   * loading: a placeholder until the value arrives. error: the value failed to load, so there
   * is no editor (saving into a blank one would overwrite the real document). no-permission:
   * the document, read-only.
   */
  state?: 'ready' | 'loading' | 'error' | 'no-permission'
  /**
   * A comment body (D97): mentions are allowed, and typing `@` opens a picker of these
   * principals, plus a typed ID as itself. Leave unset for rich text attributes, which hold no
   * mentions. Read when the editor is created.
   */
  mentionCandidates?: readonly Actor[] | null
  /** Names a mention that no candidate names, such as one in a reloaded draft. */
  principal?: (id: string) => Actor | UnknownActor
  /** No formatting toolbar. Its keyboard shortcuts (Mod-B and the like) still work. */
  hideToolbar?: boolean
  /** Shown but not editable, as while a comment is being posted. */
  disabled?: boolean
  /** Mod-Enter emits `submit` instead of adding a line break. Read when the editor is created. */
  submitShortcut?: boolean
}>()

const emit = defineEmits<{ blur: []; submit: [] }>()

const id = useId()
const labelId = `${id}-label`
const hintId = `${id}-hint`
const errorId = `${id}-error`
// Links inside the editable document cannot hold extra text, so each one points here for the
// "opens in a new tab" note that RichTextView and UrlLink put inside the link.
const newTabId = `${id}-new-tab`
const noInput = computed(() => state === 'loading' || state === 'error')
const shownHint = computed(() =>
  state === 'no-permission' ? hint || 'You can view this but not change it.' : hint,
)
const describedBy = computed(
  () => [shownHint.value && hintId, error && errorId].filter(Boolean).join(' ') || undefined,
)

const mentionsOn = mentionCandidates !== null
const normalize = (doc: unknown) => normalizeRichText(doc, { mentions: mentionsOn })
const serialize = (doc: RichDoc) => JSON.stringify(doc)
// ProseMirror needs at least one block to place the cursor and the placeholder in.
const forEditor = (doc: RichDoc): RichDoc =>
  doc.content.length ? doc : { type: 'doc', content: [{ type: 'paragraph' }] }

// The `@` picker (D97, Q5). The suggestion plugin finds the query and hands over the rows. The
// editor keeps focus; the rows are a listbox under it that it points at with
// `aria-activedescendant`, so screen readers hear the active row as the arrows move.
const listId = `${id}-mentions`
const optionId = (i: number) => `${id}-mention-${String(i)}`
type MentionCommand = (attrs: { id: string }) => void
const picker = reactive({
  open: false,
  items: [] as MentionOption[],
  active: 0,
  command: null as MentionCommand | null,
})

function choose(i: number) {
  const option = picker.items[i]
  if (!option || !picker.command) return
  // Only the ID: a mention is named from the candidates or `principal`, never a stored label.
  picker.command({ id: option.id })
}

function showPicker(p: SuggestionProps<MentionOption>) {
  picker.open = true
  picker.items = p.items
  picker.active = 0
  picker.command = p.command as MentionCommand
}

function closePicker() {
  picker.open = false
  picker.items = []
  picker.command = null
}

const pickerStatus = computed(() => {
  if (!picker.open) return ''
  const n = picker.items.length
  if (!n) return 'No suggestions.'
  const rows = `${String(n)} ${n === 1 ? 'suggestion' : 'suggestions'}`
  return `${rows}. Up and Down to choose, Enter to mention.`
})

/**
 * A mention in the editor, named by the candidates, then `principal`. Anything else is its
 * short ID: a pasted mention's `data-label` is never shown as a name.
 */
function mentionActor(mentionId: string): Actor | UnknownActor {
  return mentionCandidates?.find((c) => c.id === mentionId) ?? principal(mentionId)
}

const attributes = computed((): Record<string, string> => ({
  role: 'textbox',
  'aria-multiline': 'true',
  'aria-labelledby': labelledBy || labelId,
  ...(describedBy.value ? { 'aria-describedby': describedBy.value } : {}),
  ...(error ? { 'aria-invalid': 'true' } : {}),
  ...(mentionsOn ? { 'aria-autocomplete': 'list' } : {}),
  ...(picker.open && picker.items.length
    ? { 'aria-controls': listId, 'aria-activedescendant': optionId(picker.active) }
    : {}),
  ...(disabled ? { 'aria-disabled': 'true' } : {}),
  class: `${C.root} rich-editor min-h-20 px-2 py-1.5 outline-none`,
}))

const mention = Mention.configure({
  renderHTML: ({ options, node }) => {
    const who = mentionActor(String(node.attrs['id']))
    if (who.kind === 'unknown') {
      const attrs = mergeAttributes(options.HTMLAttributes, { class: C.mentionUnknown })
      return ['span', attrs, shortId(who.id)]
    }
    const attrs = mergeAttributes(options.HTMLAttributes, {
      class: C.mention,
      'data-kind': who.kind,
    })
    return who.kind === 'agent'
      ? ['span', attrs, who.name, ['span', { class: C.mentionAgent }, ' Agent']]
      : ['span', attrs, who.name]
  },
  renderText: ({ node }) => {
    const who = mentionActor(String(node.attrs['id']))
    return `@${who.kind === 'unknown' ? who.id : who.name}`
  },
  suggestion: {
    char: '@',
    items: ({ query }) => mentionOptions(mentionCandidates ?? [], query),
    render: () => ({
      onStart: showPicker,
      onUpdate: showPicker,
      onExit: closePicker,
      onKeyDown: ({ event }) => {
        const move = pickerKey(picker.active, picker.items.length, event.key)
        if (!move) return false
        if (move.kind === 'choose') choose(picker.active)
        else picker.active = move.active
        return true
      },
    }),
  },
})

// Mod-Enter posts a comment. It runs before HardBreak, which binds the same keys to a break.
const submitOnModEnter = Extension.create({
  name: 'submitShortcut',
  priority: 1000,
  addKeyboardShortcuts: () => ({
    'Mod-Enter': () => {
      if (!disabled) emit('submit')
      return true
    },
  }),
})

const optional: AnyExtension[] = [
  ...(mentionsOn ? [mention] : []),
  ...(submitShortcut ? [submitOnModEnter] : []),
]

// Only the closed node set is registered, so pasted content outside it is dropped by the
// schema, and what the editor emits is normalised once more on the way out.
const editor = useEditor({
  content: forEditor(normalize(model.value)),
  editable: !disabled,
  extensions: [
    Document,
    Paragraph.configure({ HTMLAttributes: { class: C.paragraph } }),
    Text,
    HardBreak,
    Heading.configure({
      levels: [...HEADING_LEVELS],
      HTMLAttributes: { class: C.heading },
    }),
    CodeBlock.configure({ HTMLAttributes: { class: C.codeBlock } }),
    BulletList.configure({ HTMLAttributes: { class: C.bulletList } }),
    OrderedList.configure({ HTMLAttributes: { class: C.orderedList } }),
    ListItem.configure({ HTMLAttributes: { class: C.listItem } }),
    ListKeymap,
    Bold.configure({ HTMLAttributes: { class: C.bold } }),
    Italic.configure({ HTMLAttributes: { class: C.italic } }),
    Code.configure({ HTMLAttributes: { class: C.code } }),
    Link.configure({
      openOnClick: false,
      autolink: true,
      protocols: ['http', 'https', 'mailto'],
      isAllowedUri: (url) => safeHref(url) !== null,
      HTMLAttributes: editorLinkAttributes(newTabId),
    }),
    UndoRedo,
    Placeholder.configure({ placeholder: () => placeholder }),
    ...optional,
  ],
  editorProps: { attributes: attributes.value },
  onUpdate: ({ editor: e }) => {
    model.value = normalize(e.getJSON())
  },
  onBlur: () => {
    emit('blur')
  },
})

// aria-describedby and aria-invalid follow the hint and error after the editor exists.
watch(attributes, (a) => editor.value?.setOptions({ editorProps: { attributes: a } }))
watch(
  () => disabled,
  (d) => editor.value?.setEditable(!d, false),
)

defineExpose({ focus: () => editor.value?.commands.focus() })

// A value set from outside (a rolled-back save, a reload) replaces the content without
// emitting an update back.
watch(
  () => serialize(normalize(model.value)),
  (next) => {
    const e = editor.value
    if (!e || serialize(normalize(e.getJSON())) === next) return
    e.commands.setContent(forEditor(JSON.parse(next) as RichDoc), { emitUpdate: false })
  },
)

onBeforeUnmount(() => editor.value?.destroy())

type Tool = {
  label: string
  /** Shown in the button. Short, because the toolbar is a quiet row of text. */
  text: string
  active: () => boolean
  run: () => void
}
const chain = () => editor.value?.chain().focus()
const tools: Tool[] = [
  {
    label: 'Bold',
    text: 'B',
    active: () => editor.value?.isActive('bold') ?? false,
    run: () => chain()?.toggleBold().run(),
  },
  {
    label: 'Italic',
    text: 'I',
    active: () => editor.value?.isActive('italic') ?? false,
    run: () => chain()?.toggleItalic().run(),
  },
  {
    label: 'Inline code',
    text: 'Code',
    active: () => editor.value?.isActive('code') ?? false,
    run: () => chain()?.toggleCode().run(),
  },
  {
    label: 'Heading',
    text: 'Heading',
    active: () => editor.value?.isActive('heading') ?? false,
    run: () => chain()?.toggleHeading({ level: HEADING_LEVELS[0] }).run(),
  },
  {
    label: 'Bulleted list',
    text: 'List',
    active: () => editor.value?.isActive('bulletList') ?? false,
    run: () => chain()?.toggleBulletList().run(),
  },
  {
    label: 'Numbered list',
    text: '1. List',
    active: () => editor.value?.isActive('orderedList') ?? false,
    run: () => chain()?.toggleOrderedList().run(),
  },
  {
    label: 'Code block',
    text: 'Block',
    active: () => editor.value?.isActive('codeBlock') ?? false,
    run: () => chain()?.toggleCodeBlock().run(),
  },
]

// One tab stop for the toolbar; arrow keys move inside it. `focused` owns the tab stop.
const toolbar = useTemplateRef<HTMLElement>('toolbar')
const focused = ref(0)
function onToolbarKey(event: KeyboardEvent) {
  const next = rovingIndex(focused.value, event.key, tools.length)
  if (next === null) return
  event.preventDefault()
  focused.value = next
  void nextTick(() => toolbar.value?.querySelectorAll('button')[next]?.focus())
}
</script>

<template>
  <div class="flex flex-col gap-1">
    <span
      v-if="!labelledBy"
      :id="labelId"
      :class="labelHidden ? 'sr-only' : 'text-secondary text-ink3'"
      >{{ label }}</span
    >
    <span :id="newTabId" hidden>(opens in a new tab)</span>
    <template v-if="state === 'loading'">
      <ValueState state="loading" :label="`Loading ${label}`" />
    </template>
    <template v-else-if="state === 'error'">
      <ValueState state="error" />
    </template>
    <template v-else-if="state === 'no-permission'">
      <div class="py-1.5">
        <RichTextView
          :doc="model"
          :label="labelledBy ? '' : label"
          :mentions="mentionsOn"
          :principal="principal"
        />
      </div>
    </template>
    <template v-else>
      <div
        v-if="!hideToolbar"
        ref="toolbar"
        role="toolbar"
        :aria-label="`${label} formatting`"
        :aria-controls="id"
        class="flex flex-wrap items-center gap-0.5"
        @keydown="onToolbarKey"
      >
        <button
          v-for="(tool, i) in tools"
          :key="tool.label"
          type="button"
          :tabindex="i === focused ? 0 : -1"
          :aria-label="tool.label"
          :aria-pressed="tool.active() ? 'true' : 'false'"
          :disabled="!editor || disabled"
          :class="[
            'min-h-7 cursor-pointer rounded-control border-0 px-2 text-secondary disabled:cursor-not-allowed disabled:text-ink3',
            tool.active() ? 'bg-selected text-ink' : 'bg-transparent text-ink2 hover:bg-selected',
            tool.text === 'B' && 'font-medium',
            tool.text === 'I' && 'italic',
          ]"
          @focus="focused = i"
          @mousedown.prevent
          @click="tool.run"
        >
          {{ tool.text }}
        </button>
      </div>
      <div
        :id="id"
        :class="[
          'rounded-control border focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-accent',
          error ? 'border-danger' : 'border-line3',
          disabled ? 'bg-surface' : 'bg-bg',
        ]"
      >
        <EditorContent :editor="editor" />
      </div>
      <template v-if="mentionsOn">
        <div
          v-if="picker.open"
          class="rounded-card border border-line2 bg-bg py-1"
          data-mention-picker
        >
          <ul
            v-if="picker.items.length"
            :id="listId"
            role="listbox"
            :aria-label="`Mention in ${label}`"
            class="m-0 flex list-none flex-col p-0"
          >
            <li
              v-for="(option, i) in picker.items"
              :id="optionId(i)"
              :key="option.id"
              role="option"
              :aria-selected="i === picker.active ? 'true' : 'false'"
              :class="[
                'flex min-h-8 cursor-pointer items-center gap-2 px-2',
                i === picker.active && 'bg-selected',
              ]"
              @mousedown.prevent
              @mousemove="picker.active = i"
              @click="choose(i)"
            >
              <span v-if="option.kind === 'unknown'" class="flex min-w-0 items-center gap-1.5">
                <PixelAvatar :id="option.id" />
                <span class="shrink-0 text-ink2">Mention by ID</span>
                <span class="truncate font-mono text-secondary text-ink">{{ option.id }}</span>
              </span>
              <ActorChip v-else :actor="option" />
            </li>
          </ul>
          <p v-else class="m-0 px-2 py-1.5 text-secondary text-ink3">
            No one here matches. Type an agent's full ID to mention it.
          </p>
        </div>
        <span role="status" class="sr-only">{{ pickerStatus }}</span>
      </template>
    </template>
    <span v-if="shownHint && !noInput" :id="hintId" class="text-secondary text-ink3">{{
      shownHint
    }}</span>
    <span v-if="error && !noInput" :id="errorId" class="text-secondary text-danger">{{
      error
    }}</span>
  </div>
</template>
