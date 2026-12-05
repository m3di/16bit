import type {
  AttributeTypeName,
  ItemCause,
  ItemValues,
  WebhookEvent,
  WebhookEventKind,
  WebhookPauseReason,
  WebhookStatus,
} from '@16bit/core'
import { Kysely, PostgresDialect, type ColumnType, type Generated } from 'kysely'
import { Migrator } from 'kysely/migration'
import pg from 'pg'
import { migrations } from './migrations/index.ts'

// Row types for the tables. Column names are snake_case as in the database;
// the wire shapes in packages/core are camelCase and mapped at the edge.

type Timestamp = ColumnType<Date, Date | string | undefined, Date | string>
type Json<T> = ColumnType<T, T | string, T | string>

type WorkspaceRole = 'owner' | 'admin' | 'member' | 'viewer' | 'finance'
type PrincipalKind = 'user' | 'agent'

// Installation-level, outside row-level security (D46).
export interface AccountTable {
  id: string
  /** Trimmed and lowercased. */
  email: string
  /** argon2id PHC string. Null only for an account with an external login (0018, D72). */
  password_hash: string | null
  name: string
  created_at: Timestamp
  /** The login a gateway sends for this person (D72), unique per installation. */
  external_login: Generated<string | null>
}

export interface SessionTable {
  id_hash: string
  account_id: string
  created_at: Timestamp
  last_seen_at: Timestamp
  expires_at: Timestamp
}

export interface WorkspaceTable {
  id: string
  name: string
  created_at: Timestamp
  next_revision_seq: Generated<number>
  next_access_seq: Generated<number>
}

export interface PrincipalTable {
  workspace_id: string
  id: string
  kind: PrincipalKind
  name: string
  workspace_role: WorkspaceRole
  /** Users only. Null for agents, for users created before M1, and for removed members. */
  account_id: Generated<string | null>
  /** Set when the member was removed (#43). A removed principal acts nowhere. */
  removed_at: Generated<Timestamp | null>
}

export interface InviteTable {
  workspace_id: string
  id: string
  token_hash: string
  workspace_role: WorkspaceRole
  created_by: string
  created_at: Timestamp
  expires_at: Timestamp
  used_at: Timestamp | null
  /** Only the account with this external login may redeem it (0018, D72). */
  external_login: Generated<string | null>
}

/** One key per agent principal; its hub and role are its single hub_grant (D47). */
export interface AgentKeyTable {
  workspace_id: string
  principal_id: string
  principal_kind: Generated<'agent'>
  secret_hash: string
  created_by: string
  created_at: Timestamp
  expires_at: Timestamp | null
  revoked_at: Timestamp | null
}

export interface HubGrantTable {
  workspace_id: string
  hub_id: string
  principal_id: string
  /** Must match principal.kind; defaults to 'user'. */
  principal_kind: Generated<PrincipalKind>
  hub_role: 'hub_admin' | 'editor' | 'commenter' | 'viewer'
}

export interface AccessLogTable {
  workspace_id: string
  seq: number
  actor: string
  action: string
  target: string
  detail: Json<Record<string, unknown>>
  at: Timestamp
}

export interface FolderTable {
  workspace_id: string
  id: string
  hub_id: string
  parent_id: string | null
  name: string
  color: string
  id_prefix: string
  item_count: Generated<number>
  version: Generated<number>
  next_seq: Generated<number>
  title_attribute_id: Generated<string | null>
  /** Hub rows only: the hub's description attribute, a rich text one (0020, D101). */
  description_attribute_id: Generated<string | null>
  /** Set at creation, never changed (0016, D76). */
  views_only: Generated<boolean>
  /** Hub rows only: the folder the hub opens on, null for the root (0016, D76). */
  opens_on_folder_id: Generated<string | null>
}

/** A folder's root view (0016, D76): `tree` as packages/core's `parseViewTree` reads it. */
export interface ViewTable {
  workspace_id: string
  id: string
  hub_id: string
  folder_id: string
  tree: Json<Record<string, unknown>>
  version: Generated<number>
  updated_at: Timestamp
  updated_by: string
}

export interface AttributeTable {
  workspace_id: string
  id: string
  hub_id: string
  name: string
  type: AttributeTypeName
  config: Json<Record<string, unknown>>
  indexed: Generated<boolean>
  version: Generated<number>
}

export interface FolderAttributeTable {
  workspace_id: string
  hub_id: string
  folder_id: string
  attribute_id: string
  position: number
  required: Generated<boolean>
}

export interface ItemTable {
  workspace_id: string
  id: string
  hub_id: string
  folder_id: string
  seq_id: number
  /** The item's external key (D64), unique per hub; null when it has none. */
  external_key: string | null
  values: Json<ItemValues>
  version: Generated<number>
  updated_at: Timestamp
  updated_by: string
}

/** Derived typed copies of indexed values (D6). Exactly one of num, txt, ts is set. */
export interface ItemIndexTable {
  workspace_id: string
  /** The item's hub (0017); filled from the item when a writer leaves it out. */
  hub_id: Generated<string>
  attribute_id: string
  item_id: string
  ord: Generated<number>
  num: number | null
  txt: string | null
  ts: ColumnType<Date | null, Date | string | null, Date | string | null>
}

/** One row per item a relation value links to (D7). Kept in step with item.values. */
export interface LinkTable {
  workspace_id: string
  from_item: string
  attribute_id: string
  to_item: string
}

export interface RevisionTable {
  workspace_id: string
  seq: number
  item_id: string
  /** The item's hub, kept after the item is deleted, for row-level security (#44). */
  hub_id: string
  version: number
  patch: Json<Record<string, unknown>>
  actor: string
  /** Why the write happened (D63), the shape of `itemCauseSchema`; jsonb since 0014. */
  cause: Json<ItemCause | null>
  at: Timestamp
  /** The client's ID for the write (D59), unique per workspace and actor where set (0012). */
  client_mutation_id: string | null
}

/**
 * A comment on an item (0020, D93, D94). `seq` is its place among the item's changes, fixed;
 * `changed_seq` the latest change, which the feed reads (D96). A tombstone has no body.
 */
export interface CommentTable {
  workspace_id: string
  id: string
  hub_id: string
  item_id: string
  seq: number
  changed_seq: number
  author: string
  /** The body document (`commentBodyDocSchema`); null on a tombstone. */
  body: Json<Record<string, unknown>> | null
  body_text: string | null
  /** `Timestamp` already makes it optional on insert (its default is now()). */
  created_at: Timestamp
  edited_at: Timestamp | null
  deleted_at: Timestamp | null
  deleted_by: string | null
  /** Why it was deleted, a cause's shape (D63); only on a tombstone. */
  deleted_cause: Json<ItemCause> | null
  /** The author's ID for the create (D59), unique per workspace and author where set. */
  client_mutation_id: string | null
}

/** One principal a comment mentions (0020, D97), at the change that added the mention. */
export interface CommentMentionTable {
  workspace_id: string
  principal_id: string
  seq: number
  comment_id: string
  /** The comment's hub (a composite foreign key holds it). */
  hub_id: string
}

/** One principal's reaction of one kind (0020, D98). Written only by `set_reaction()`. */
export interface CommentReactionTable {
  workspace_id: string
  comment_id: string
  kind: 'agree' | 'seen'
  principal_id: string
  at: Timestamp
}

/** IDs of deleted hubs (D52, #111). Written by delete_hub() only; the API role can't read it. */
export interface DeletedHubTable {
  workspace_id: string
  id: string
  deleted_at: Generated<Timestamp>
  deleted_by: string
}

export interface DeletedAttributeTable {
  workspace_id: string
  id: string
  hub_id: string
  deleted_at: Generated<Timestamp>
  deleted_by: string | null
}

/**
 * A webhook (0022, D109). The app role can't SELECT `secret` or `previous_secret`: select
 * columns by name, never `selectAll()`, and read the secrets only from `webhook_lease()`.
 */
export interface WebhookTable {
  workspace_id: string
  id: string
  hub_id: string
  url: string
  events: WebhookEventKind[]
  folder_ids: Generated<string[]>
  /** AES-256-GCM under `WEBHOOK_SECRET_KEY`: IV, ciphertext and tag. */
  secret: Buffer
  previous_secret: Buffer | null
  previous_secret_until: Timestamp | null
  status: Generated<WebhookStatus>
  paused_reason: WebhookPauseReason | null
  paused_at: Timestamp | null
  delivers_as: string
  cursor_seq: number
  delivering_until: Timestamp | null
  created_by: string
  created_at: Timestamp
  updated_at: Timestamp
  version: Generated<number>
}

/** One webhook's delivery of one change (0022, D109): the outbox. */
export interface WebhookDeliveryTable {
  workspace_id: string
  hub_id: string
  webhook_id: string
  seq: number
  event: WebhookEventKind
  body: Json<WebhookEvent>
  attempts: Generated<number>
  created_at: Timestamp
  last_attempt_at: Timestamp | null
  /** Set while pending; null once delivered. */
  next_attempt_at: Timestamp | null
  delivered_at: Timestamp | null
  response_status: number | null
  error: string | null
}

export interface Database {
  account: AccountTable
  session: SessionTable
  workspace: WorkspaceTable
  principal: PrincipalTable
  folder: FolderTable
  attribute: AttributeTable
  folder_attribute: FolderAttributeTable
  item: ItemTable
  item_index: ItemIndexTable
  link: LinkTable
  revision: RevisionTable
  invite: InviteTable
  agent_key: AgentKeyTable
  hub_grant: HubGrantTable
  access_log: AccessLogTable
  deleted_hub: DeletedHubTable
  deleted_attribute: DeletedAttributeTable
  view: ViewTable
  comment: CommentTable
  comment_mention: CommentMentionTable
  comment_reaction: CommentReactionTable
  webhook: WebhookTable
  webhook_delivery: WebhookDeliveryTable
}

// bigint (int8) columns hold versions, counters, and sequence numbers, all far below 2^53.
const types = new pg.TypeOverrides()
types.setTypeParser(pg.types.builtins.INT8, Number)

/**
 * A pool whose `end()` resolves only once every client's socket has closed (#103). pg-pool's own
 * `end()` resolves as soon as it has asked its idle clients to end, before their sockets close,
 * so a server-side termination in that window (`DROP DATABASE ... WITH (FORCE)` in tests) reached
 * a client with no one listening and crashed the process. This covers shutdown only. A pooled
 * client terminated at any other time (a Postgres restart, `pg_terminate_backend`, a network drop)
 * is reported as the pool's `error` event, which `createDb` listens to (#107).
 */
export class ClosingPool extends pg.Pool {
  readonly #open = new Set<pg.PoolClient>()

  constructor(config: pg.PoolConfig) {
    super(config)
    this.on('connect', (client) => {
      this.#open.add(client)
      // A checked-out client has no pg-pool listener, so a socket error mid-query (ECONNRESET)
      // would be uncaught. The query already rejects with it and the pool discards the client on
      // release; idle drops are logged by the pool's own `error` listener in createDb (#107).
      client.on('error', () => {})
      client.once('end', () => this.#open.delete(client))
    })
  }

  override async end(): Promise<void> {
    await super.end()
    await Promise.all(
      [...this.#open].map((client) => new Promise<void>((done) => client.once('end', done))),
    )
  }
}

/** Connections in one API instance's pool, unless `DATABASE_POOL_MAX` says otherwise (D107). */
export const DEFAULT_DATABASE_POOL_MAX = 10
/** Far above any sensible pool: a typo with an extra digit is refused, not served. */
const MAX_DATABASE_POOL_MAX = 1000

/**
 * `DATABASE_POOL_MAX` (D107): a whole number from 1 to 1,000, the connections one API instance
 * may hold. Unset or empty keeps 10. Instances times this must stay under Postgres's
 * `max_connections`, and aggregate `work_mem` is sized against it (aggregate.ts). Throws on
 * anything else, so a typo stops the server instead of running with a pool nobody chose.
 */
export function databasePoolMaxFromEnv(env: NodeJS.ProcessEnv): number {
  const raw = env['DATABASE_POOL_MAX']
  if (raw === undefined || raw.trim() === '') return DEFAULT_DATABASE_POOL_MAX
  const max = /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN
  if (!Number.isSafeInteger(max) || max < 1 || max > MAX_DATABASE_POOL_MAX) {
    throw new Error(
      `DATABASE_POOL_MAX must be a whole number from 1 to ${String(MAX_DATABASE_POOL_MAX)}, not "${raw}"`,
    )
  }
  return max
}

function logPoolError(error: Error): void {
  const code = (error as { code?: unknown }).code
  console.error(
    `db: pooled connection lost${typeof code === 'string' ? ` (${code})` : ''}, discarded: ${error.message}`,
  )
}

/** The pool behind each `createDb` instance, for `/metrics` (M7-03). */
const pools = new WeakMap<Kysely<Database>, { pool: pg.Pool; max: number }>()

/**
 * The pool emits `error` when Postgres drops a connection it holds (a restart,
 * `pg_terminate_backend`, a network drop). pg-pool has already discarded that client, and the next
 * query opens a new one; without a listener the event would crash the process (#107). A query in
 * flight on a dropped connection still rejects as usual. After Postgres terminates a query in
 * flight, the next query can still fail once on the dying connection before the pool drops it.
 */
export function createDb(
  connectionString: string,
  options: { poolMax?: number } = {},
): Kysely<Database> {
  const max = options.poolMax ?? DEFAULT_DATABASE_POOL_MAX
  const pool = new ClosingPool({ connectionString, max, types })
  pool.on('error', logPoolError)
  const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) })
  pools.set(db, { pool, max })
  return db
}

export interface PoolStats {
  /** Connections open, checked out or idle. */
  total: number
  idle: number
  /** Queries waiting for a connection. */
  waiting: number
  max: number
}

/** How `db`'s pool is used now, or null for a Kysely instance `createDb` did not make. */
export function poolStats(db: Kysely<Database>): PoolStats | null {
  const entry = pools.get(db)
  if (!entry) return null
  const { pool, max } = entry
  return { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount, max }
}

/** Applies every pending migration. Throws if one fails; earlier ones stay applied. */
export async function migrateToLatest(db: Kysely<Database>): Promise<string[]> {
  const migrator = new Migrator({
    db,
    provider: { getMigrations: () => Promise.resolve(migrations) },
  })
  const { error, results = [] } = await migrator.migrateToLatest()
  if (error) {
    const failed = results.find((r) => r.status === 'Error')?.migrationName
    throw new Error(failed ? `migration ${failed} failed` : 'migrations did not run', {
      cause: error,
    })
  }
  return results.filter((r) => r.status === 'Success').map((r) => r.migrationName)
}
