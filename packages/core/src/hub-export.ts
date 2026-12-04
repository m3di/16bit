import { z } from 'zod'
import { revisionEntrySchema, seqSchema } from './api.ts'
import { commentSchema } from './comment.ts'
import { idSchema, itemSchema, principalRefSchema, timestampSchema } from './entities.ts'
import { hubTemplateSchema } from './hub-template.ts'

// Full hub export (#214, D73, D110; M7-01). Served from M7-05:
//
//   GET /v1/workspaces/:workspaceId/hubs/:hubId/export    `hub.export` (hub admins)
//
// The answer is one streamed NDJSON file (`application/x-ndjson`): one `hubExportLineSchema`
// per line, compact JSON, `\n` after each. Everything is read as the caller, under row-level
// security, in one snapshot whose `seq` the header carries (D58), so the file is the hub as it
// was at that `seq`. Lines come in this order, each section in a stable order:
//
//   1. `header`: the format, version, hub and `seq`.
//   2. `template`: the hub's folders, attributes and root views in the D71 shape. Unlike a
//      template export it is not run through `checkHubTemplate`: a relation into another hub is
//      kept as it is, so the file holds what the hub holds.
//   3. `item`: every item, with values and external key, by folder then number.
//   4. `link`: every relation value as a link, by source item. A target in a hub the exporter
//      can't read is listed by ID only (`targetHubId: null`), never its values.
//   5. `revision`: every item's history, by item then `seq`, with causes (D63).
//   6. `comment`: every comment, tombstones included, with reactions, by item then `seq`.
//   7. `principal`: the name and kind of every principal named above (D106).
//   8. `end`: the counts of each kind of line. A file without it was cut short.
//
// No import in M7 (D110): restoring is the database backup's job.

export const HUB_EXPORT_FORMAT = '16bit.hub-export'
export const HUB_EXPORT_VERSION = 1
export const HUB_EXPORT_CONTENT_TYPE = 'application/x-ndjson'

export const hubExportHeaderSchema = z.strictObject({
  type: z.literal('header'),
  format: z.literal(HUB_EXPORT_FORMAT),
  version: z.literal(HUB_EXPORT_VERSION, {
    error: `Only version ${String(HUB_EXPORT_VERSION)} exports can be read`,
  }),
  workspaceId: idSchema,
  hubId: idSchema,
  /** The snapshot's `seq` (D58): every change up to it is in the file, none after it. */
  seq: seqSchema,
  exportedAt: timestampSchema,
  /** The hub admin who exported it. */
  exportedBy: idSchema,
})

export const hubExportTemplateLineSchema = z.strictObject({
  type: z.literal('template'),
  template: hubTemplateSchema,
})

export const hubExportItemLineSchema = z.strictObject({
  type: z.literal('item'),
  item: itemSchema,
})

/**
 * One relation value as a link (D7). `targetHubId` is the target's hub when the exporter can
 * read the target, else null: the target is then named by ID only.
 */
export const hubExportLinkLineSchema = z.strictObject({
  type: z.literal('link'),
  attributeId: idSchema,
  sourceId: idSchema,
  targetId: idSchema,
  targetHubId: idSchema.nullable(),
})

export const hubExportRevisionLineSchema = z.strictObject({
  type: z.literal('revision'),
  itemId: idSchema,
  revision: revisionEntrySchema,
})

export const hubExportCommentLineSchema = z.strictObject({
  type: z.literal('comment'),
  comment: commentSchema,
})

export const hubExportPrincipalLineSchema = z.strictObject({
  type: z.literal('principal'),
  principal: principalRefSchema,
})

export const hubExportEndSchema = z.strictObject({
  type: z.literal('end'),
  counts: z.strictObject({
    items: z.int().min(0),
    links: z.int().min(0),
    revisions: z.int().min(0),
    comments: z.int().min(0),
    principals: z.int().min(0),
  }),
})

/** One line of an export. The first is a `header`, the last an `end`. */
export const hubExportLineSchema = z.discriminatedUnion('type', [
  hubExportHeaderSchema,
  hubExportTemplateLineSchema,
  hubExportItemLineSchema,
  hubExportLinkLineSchema,
  hubExportRevisionLineSchema,
  hubExportCommentLineSchema,
  hubExportPrincipalLineSchema,
  hubExportEndSchema,
])
export type HubExportLine = z.infer<typeof hubExportLineSchema>

/** The order lines come in: no line's type comes before one listed earlier. */
export const HUB_EXPORT_LINE_ORDER = [
  'header',
  'template',
  'item',
  'link',
  'revision',
  'comment',
  'principal',
  'end',
] as const satisfies readonly HubExportLine['type'][]
