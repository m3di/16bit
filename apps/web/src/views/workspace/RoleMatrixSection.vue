<script setup lang="ts">
import { computed } from 'vue'
import { DataTable, SettingsSection, type TableColumn } from '../../ui/index.ts'
import {
  CELL_TEXT,
  hubRoleCapText,
  roleMatrices,
  type MatrixCell,
  type MatrixRow,
  type RoleMatrix,
} from './role-matrix.ts'

// "What each role can do": read-only, generated from `can()` (issue 138). It needs no request,
// so it has no loading, empty or error state of its own; the page's states cover it.

const matrices = roleMatrices()
const capText = hubRoleCapText()

function columnsOf(m: RoleMatrix): TableColumn[] {
  return [
    { key: 'action', label: 'Action', rowHeader: true, wrap: true },
    ...m.columns.map((c) => ({ key: c.key, label: c.label, wrap: true })),
  ]
}

const rowsOf = (m: RoleMatrix) => m.rows.map((r) => ({ id: r.key, ...r }))

const cellOf = (row: MatrixRow, key: string): MatrixCell | undefined => row.cells[key]
const limitsOf = (row: MatrixRow, key: string) => {
  const cell = cellOf(row, key)
  return cell?.kind === 'limited' ? cell.limits : []
}
const plainOf = (row: MatrixRow, key: string) => {
  const cell = cellOf(row, key)
  return cell && cell.kind !== 'limited' ? cell.kind : undefined
}

const tables = computed(() => [
  {
    key: 'workspace',
    title: 'What each role can do',
    description: 'A workspace role sets what someone can do; a hub grant sets where.',
    caption: 'What each workspace role and an agent key can do in this workspace',
    columns: columnsOf(matrices.workspace),
    rows: rowsOf(matrices.workspace),
  },
  {
    key: 'hub',
    title: 'What each hub role can do',
    description: capText,
    caption: 'What each hub role can do inside a hub',
    columns: columnsOf(matrices.hub),
    rows: rowsOf(matrices.hub),
  },
])
</script>

<template>
  <SettingsSection
    v-for="t in tables"
    :key="t.key"
    :title="t.title"
    :description="t.description"
    :data-role-matrix="t.key"
  >
    <DataTable
      mode="static"
      :caption="t.caption"
      :columns="t.columns"
      :rows="t.rows"
      :min-width="720"
      :row-attrs="(row) => ({ 'data-matrix-row': row.key })"
    >
      <template #cell="{ row, column }">
        <template v-if="column.key === 'action'">{{ row.label }}</template>
        <div
          v-else-if="cellOf(row, column.key)?.kind === 'limited'"
          class="relative flex flex-col py-1"
          :data-cell="column.key"
        >
          <!-- Each limit is a list item, so screen readers hear them apart, not as one run of
               text (issue 189). role="list" keeps Safari's list semantics without bullets.
               `relative` contains the absolutely placed sr-only span; keep it. -->
          <span>{{ CELL_TEXT.yes }}<span class="sr-only">, with limits:</span></span>
          <ul role="list" class="text-secondary text-ink3">
            <li v-for="limit in limitsOf(row, column.key)" :key="limit">{{ limit }}</li>
          </ul>
        </div>
        <span
          v-else-if="plainOf(row, column.key)"
          :class="plainOf(row, column.key) === 'no' && 'text-secondary text-ink3'"
          :data-cell="column.key"
          >{{ CELL_TEXT[plainOf(row, column.key)!] }}</span
        >
      </template>
    </DataTable>
  </SettingsSection>
</template>
