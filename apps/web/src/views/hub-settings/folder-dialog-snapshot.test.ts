// @vitest-environment happy-dom
import type { HubDescription } from '@16bit/core'
import { describe, expect, it } from 'vitest'
import { reactive } from 'vue'
import { flush, mountIn, typeInto } from '../../test/mount.ts'
import { fakeApi, json } from '../hub/fixtures.test-utils.ts'
import FolderDialog from './FolderDialog.vue'
import { description, HUB, WS } from './fixtures.test-utils.ts'
import { useHubSettings } from './useHubSettings.ts'

// issue 233: the hub page reads the hub again live while a folder dialog is open. The dialog
// saves against the folder as it was when it opened, so a change made meanwhile is a 409 and a
// folder deleted meanwhile a 404, never an overwrite and never a new folder.

const sprints = (d: HubDescription) => {
  const f = d.folders.find((x) => x.id === 'sprints')
  if (!f) throw new Error('fixture has no sprints folder')
  return f
}

function open(answer: () => Response) {
  const api = fakeApi((call) =>
    call.path === `/v1/workspaces/${WS}/hubs/${HUB}` ? json(description()) : answer(),
  )
  const model = useHubSettings(WS, HUB, api.fetchFn)
  const props = reactive({ open: true, description: description(), folderId: 'sprints', model })
  const view = mountIn(FolderDialog, props)
  const input = view.get('input[data-folder-name]')
  const form = view.get('form')
  return {
    api,
    props,
    view,
    rename: (value: string) => typeInto(input, value),
    save: async () => {
      await form.trigger('submit')
      await flush()
      await flush()
    },
    writes: () => api.calls.filter((c) => c.method !== 'GET'),
  }
}

describe('FolderDialog while the page reads the hub again', () => {
  it('saves with the version it opened on, so their rename is a conflict', async () => {
    const before = sprints(description())
    const theirs = { ...before, name: 'Their name', version: before.version + 1 }
    const dialog = open(() => json({ error: 'conflict', message: 'Stale', current: theirs }, 409))
    // The live read brings their rename while the dialog is open.
    const fresh = description()
    fresh.folders = fresh.folders.map((f) => (f.id === 'sprints' ? theirs : f))
    dialog.props.description = fresh
    await flush()

    await dialog.rename('Mine')
    await dialog.save()
    expect(dialog.writes()).toEqual([
      {
        method: 'PATCH',
        path: '/v1/workspaces/w1/folders/sprints',
        body: { version: before.version, name: 'Mine' },
      },
    ])
    expect(dialog.view.text()).toContain('Someone else changed this folder')
    expect(dialog.props.open).toBe(true)
  })

  it('never creates a folder when the one being edited was deleted meanwhile', async () => {
    const before = sprints(description())
    const dialog = open(() => json({ error: 'not_found', message: 'Not found' }, 404))
    const fresh = description()
    fresh.folders = fresh.folders.filter((f) => f.id !== 'sprints' && f.parentId !== 'sprints')
    dialog.props.description = fresh
    await flush()

    await dialog.rename('Mine')
    await dialog.save()
    expect(dialog.writes().map((c) => [c.method, c.path, c.body])).toEqual([
      ['PATCH', '/v1/workspaces/w1/folders/sprints', { version: before.version, name: 'Mine' }],
    ])
    expect(dialog.view.text()).toContain('This folder is no longer available.')
    expect(dialog.props.open).toBe(true)
  })
})
