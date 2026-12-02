import { defaultViewTree, HUB_TEMPLATE_FORMAT, type HubTemplateInput } from '@16bit/core'

/** A template as export sends it: two folders under the hub, one under a folder, a view. */
export const sampleTemplate = (): HubTemplateInput => ({
  format: HUB_TEMPLATE_FORMAT,
  version: 1,
  hub: {
    id: 'h1',
    name: 'Parcel Tracker',
    color: 'blue',
    idPrefix: 'PT',
    titleAttributeId: 'title',
    opensOnFolderId: 'home',
    attributes: [{ attributeId: 'title', required: true }],
  },
  folders: [
    {
      id: 'tasks',
      parentId: 'h1',
      name: 'Tasks',
      color: 'green',
      attributes: [{ attributeId: 'title' }, { attributeId: 'stage' }],
    },
    { id: 'home', parentId: 'h1', name: 'Home', color: 'grey', viewsOnly: true },
    { id: 'done', parentId: 'tasks', name: 'Done', color: 'grey' },
  ],
  attributes: [
    { id: 'title', name: 'Title', type: 'text', config: {} },
    {
      id: 'stage',
      name: 'Stage',
      type: 'select',
      indexed: true,
      config: { options: [{ id: 'todo', label: 'To do', color: 'grey' }] },
    },
  ],
  views: [{ folderId: 'home', tree: defaultViewTree('tasks', { viewsOnly: false }) }],
})

/** A granted hub list entry, as `POST /hubs/import` answers. */
export const importedHub = {
  access: 'granted',
  hubRole: 'hub_admin',
  workspaceId: 'w',
  id: 'h-new',
  hubId: 'h-new',
  parentId: null,
  name: 'Parcel Tracker',
  color: 'blue',
  idPrefix: 'PT2',
  itemCount: 0,
  version: 1,
} as const
