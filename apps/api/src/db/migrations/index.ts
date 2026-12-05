import type { Migration } from 'kysely/migration'
import * as m0001 from './0001_initial.ts'
import * as m0002 from './0002_item_index.ts'
import * as m0003 from './0003_auth_access.ts'
import * as m0004 from './0004_auth_functions.ts'
import * as m0005 from './0005_agent_key_lookup.ts'
import * as m0006 from './0006_link.ts'
import * as m0007 from './0007_principal_removed.ts'
import * as m0008 from './0008_row_level_security.ts'
import * as m0009 from './0009_schema_writes.ts'
import * as m0010 from './0010_invite_update_owner.ts'
import * as m0011 from './0011_deleted_attribute.ts'
import * as m0012 from './0012_mutation_ids.ts'
import * as m0013 from './0013_hub_prefix_unique.ts'
import * as m0014 from './0014_revision_cause.ts'
import * as m0015 from './0015_item_external_key.ts'
import * as m0016 from './0016_views.ts'
import * as m0017 from './0017_item_index_hub.ts'
import * as m0018 from './0018_external_login.ts'
import * as m0019 from './0019_hidden_neighbours.ts'
import * as m0020 from './0020_comments.ts'
import * as m0021 from './0021_active_principals.ts'
import * as m0022 from './0022_rate_limits_webhooks.ts'
import * as m0023 from './0023_revision_steps.ts'
import * as m0024 from './0024_webhook_rotate.ts'
import * as m0025 from './0025_rate_limit_sweep_after.ts'

// Listed explicitly instead of read from disk, so migrations survive bundling into the image.
// Names sort in run order.
export const migrations: Record<string, Migration> = {
  '0001_initial': m0001,
  '0002_item_index': m0002,
  '0003_auth_access': m0003,
  '0004_auth_functions': m0004,
  '0005_agent_key_lookup': m0005,
  '0006_link': m0006,
  '0007_principal_removed': m0007,
  '0008_row_level_security': m0008,
  '0009_schema_writes': m0009,
  '0010_invite_update_owner': m0010,
  '0011_deleted_attribute': m0011,
  '0012_mutation_ids': m0012,
  '0013_hub_prefix_unique': m0013,
  '0014_revision_cause': m0014,
  '0015_item_external_key': m0015,
  '0016_views': m0016,
  '0017_item_index_hub': m0017,
  '0018_external_login': m0018,
  '0019_hidden_neighbours': m0019,
  '0020_comments': m0020,
  '0021_active_principals': m0021,
  '0022_rate_limits_webhooks': m0022,
  '0023_revision_steps': m0023,
  '0024_webhook_rotate': m0024,
  '0025_rate_limit_sweep_after': m0025,
}
