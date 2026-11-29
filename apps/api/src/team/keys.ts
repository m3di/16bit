import type { Kysely } from 'kysely'
import { appendAccessLog, seedHubGrant } from '../access-log.ts'
import { hashAgentSecret, newAgentSecret } from '../auth/agent-key.ts'
import type { Database } from '../db/database.ts'
import { BUILD_HUB, TEAM_OWNER, TEAM_WORKSPACE } from './build-hub.ts'

// `pnpm build-hub:keys` (D91): one editor agent key per role on the Build hub, so the hub's
// history says who did what (D9). Each role keeps one principal for good; rotating gives it a new
// secret in place, so the old one stops working at once and the history keeps its actor. Logged
// like a revoke and a create made through the API (D48). Hygiene, not a security boundary: the
// boundary is D28, one hub per key, as an editor.

export const TEAM_ROLES = [
  'lead',
  'backend',
  'frontend',
  'design-system',
  'infra',
  'qa',
  'reviewer',
] as const
export type TeamRole = (typeof TEAM_ROLES)[number]

export const isTeamRole = (role: string): role is TeamRole =>
  (TEAM_ROLES as readonly string[]).includes(role)

/** The role's principal in the `team` workspace. */
export const rolePrincipalId = (role: TeamRole): string => `agent-${role}`

/**
 * Creates or rotates the keys of `roles` and returns their new secrets, which are stored only as
 * hashes. The Build hub must exist (`team:seed`). A role whose principal was removed is refused.
 */
export async function rotateRoleKeys(
  db: Kysely<Database>,
  roles: readonly TeamRole[] = TEAM_ROLES,
): Promise<Map<TeamRole, string>> {
  const ws = TEAM_WORKSPACE.id
  const secrets = new Map<TeamRole, string>()
  await db.transaction().execute(async (trx) => {
    const hub = await trx
      .selectFrom('folder')
      .select('id')
      .where('workspace_id', '=', ws)
      .where('id', '=', BUILD_HUB.id)
      .executeTakeFirst()
    if (!hub) throw new Error('the Build hub does not exist yet; run `pnpm team:seed` first')
    for (const role of roles) {
      const principalId = rolePrincipalId(role)
      await trx
        .insertInto('principal')
        .values({
          workspace_id: ws,
          id: principalId,
          kind: 'agent',
          name: role,
          workspace_role: 'member',
        })
        .onConflict((oc) => oc.columns(['workspace_id', 'id']).doNothing())
        .execute()
      const principal = await trx
        .selectFrom('principal')
        .select(['kind', 'removed_at'])
        .where('workspace_id', '=', ws)
        .where('id', '=', principalId)
        .executeTakeFirstOrThrow()
      if (principal.kind !== 'agent' || principal.removed_at !== null) {
        throw new Error(`${principalId} is not a live agent in ${ws}; not rotated`)
      }
      // Editor unless a hub admin has changed the grant since; never two grants (D47).
      await seedHubGrant(
        trx,
        ws,
        { hubId: BUILD_HUB.id, principalId, hubRole: 'editor' },
        TEAM_OWNER.id,
      )
      const grant = await trx
        .selectFrom('hub_grant')
        .select(['hub_id', 'hub_role'])
        .where('workspace_id', '=', ws)
        .where('principal_id', '=', principalId)
        .executeTakeFirst()
      if (grant?.hub_id !== BUILD_HUB.id) {
        throw new Error(`${principalId} has no grant on the Build hub; not rotated`)
      }

      const secret = newAgentSecret()
      const previous = await trx
        .selectFrom('agent_key')
        .select('revoked_at')
        .where('workspace_id', '=', ws)
        .where('principal_id', '=', principalId)
        .forUpdate()
        .executeTakeFirst()
      if (previous) {
        await trx
          .updateTable('agent_key')
          .set({
            secret_hash: hashAgentSecret(secret),
            created_by: TEAM_OWNER.id,
            created_at: new Date(),
            expires_at: null,
            revoked_at: null,
          })
          .where('workspace_id', '=', ws)
          .where('principal_id', '=', principalId)
          .execute()
        if (previous.revoked_at === null) {
          await appendAccessLog(trx, {
            workspaceId: ws,
            actor: TEAM_OWNER.id,
            action: 'key.revoke',
            target: principalId,
            detail: { hubId: BUILD_HUB.id, rotated: true },
          })
        }
      } else {
        await trx
          .insertInto('agent_key')
          .values({
            workspace_id: ws,
            principal_id: principalId,
            secret_hash: hashAgentSecret(secret),
            created_by: TEAM_OWNER.id,
            expires_at: null,
          })
          .execute()
      }
      await appendAccessLog(trx, {
        workspaceId: ws,
        actor: TEAM_OWNER.id,
        action: 'key.create',
        target: principalId,
        detail: { hubId: BUILD_HUB.id, hubRole: grant.hub_role, name: role, expiresAt: null },
      })
      secrets.set(role, secret)
    }
  })
  return secrets
}
