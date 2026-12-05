import { createSSRApp, h } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { describe, expect, it } from 'vitest'
import RoleMatrixSection from './RoleMatrixSection.vue'

// Screen readers hear a limited cell as "Yes, with limits:" and then a list, one limit per
// item, never one run of text (issue 189).

async function render() {
  return renderToString(createSSRApp({ render: () => h(RoleMatrixSection) }))
}

const cellHtml = (html: string, row: string, column: string) => {
  const rowStart = html.indexOf(`data-matrix-row="${row}"`)
  if (rowStart === -1) throw new Error(`no row ${row}`)
  const rowHtml = html.slice(rowStart, html.indexOf('</tr>', rowStart))
  const start = rowHtml.indexOf(`data-cell="${column}"`)
  if (start === -1) throw new Error(`no cell ${row} / ${column}`)
  return rowHtml.slice(start, rowHtml.indexOf('</td>', start))
}

describe('RoleMatrixSection', () => {
  it('lists each limit of a limited cell as its own item', async () => {
    const cell = cellHtml(await render(), 'grant.change', 'hub_admin')
    expect(cell).toContain('Yes<span class="sr-only">, with limits:</span>')
    expect(cell).toContain('<ul role="list"')
    expect(cell.match(/<li>/g)).toHaveLength(2)
    expect(cell).toContain('<li>Not their own grant</li>')
    expect(cell).toContain('<li>Not a workspace owner’s or admin’s grant</li>')
  })

  it('shows a plain Yes or No as text, with no list', async () => {
    const html = await render()
    expect(cellHtml(html, 'invite', 'owner')).toContain('>Yes<')
    expect(cellHtml(html, 'invite', 'owner')).not.toContain('<ul')
    expect(cellHtml(html, 'invite', 'member')).toContain('>No<')
  })
})
