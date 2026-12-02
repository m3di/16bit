import { memberPageSchema, type Me, type Principal, type PrincipalRef } from '@16bit/core'
import { computed, ref, shallowReactive } from 'vue'
import { asRequestError, getAllPages, type ApiRequestError, type Fetch } from '../../api/client.ts'
import { shortId, type Actor } from '../../ui/index.ts'

/**
 * Names for actor values. People come from `GET /members` and the signed-in account. The list
 * has no agents and no removed members; those are named by `remember`, from the `principals` a
 * response carries (M6, D106: the item read, comments, activity). An actor nobody named shows
 * its avatar and a short ID, never an invented name.
 *
 * - `loading`: the list is on its way.
 * - `ready`: the list was read.
 * - `unavailable`: the reader may not list members (agents get 403). Only the signed-in user
 *   can be named and picked.
 * - `error`: another failure; `retry` reads it again.
 */
export type MembersState =
  | { state: 'loading' }
  | { state: 'ready' }
  | { state: 'unavailable' }
  | { state: 'error'; error: ApiRequestError }

export function usePrincipals(
  workspaceId: string,
  me: () => Me | null,
  fetchFn: Fetch = (...args) => fetch(...args),
) {
  const members = ref<Principal[]>([])
  const status = ref<MembersState>({ state: 'loading' })
  let running: Promise<void> | null = null

  async function fetchMembers() {
    status.value = { state: 'loading' }
    try {
      const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}/members`
      members.value = await getAllPages(path, memberPageSchema, fetchFn)
      status.value = { state: 'ready' }
    } catch (thrown) {
      const error = asRequestError(thrown)
      status.value = error.status === 403 ? { state: 'unavailable' } : { state: 'error', error }
    }
  }

  function load(): Promise<void> {
    running ??= fetchMembers().finally(() => {
      running = null
    })
    return running
  }

  /** The signed-in person as an actor in this workspace, if signed in as a person here. */
  const self = computed((): Actor | null => {
    const m = me()
    if (m?.kind !== 'person') return null
    const membership = m.memberships.find((x) => x.workspace.id === workspaceId)
    return membership ? { id: membership.principalId, name: m.account.name, kind: 'person' } : null
  })

  /** Principals named by responses (D106), agents and removed members included. */
  const named = shallowReactive(new Map<string, Actor>())
  /** Keeps the names a response gives (its `principals`). A newer name replaces an older one. */
  function remember(refs: readonly PrincipalRef[] | undefined) {
    for (const r of refs ?? []) {
      const actor: Actor = { id: r.id, name: r.name, kind: r.kind === 'agent' ? 'agent' : 'person' }
      const held = named.get(r.id)
      if (!held || held.name !== actor.name || held.kind !== actor.kind) named.set(r.id, actor)
    }
  }

  const known = computed(() => {
    const out = new Map<string, Actor>(named)
    for (const p of members.value) {
      out.set(p.id, { id: p.id, name: p.name, kind: p.kind === 'agent' ? 'agent' : 'person' })
    }
    if (self.value && !out.has(self.value.id)) out.set(self.value.id, self.value)
    return out
  })

  /** An actor by principal ID. One that cannot be named shows a short form of its ID. */
  function actor(id: string): Actor & { known: boolean } {
    const found = known.value.get(id)
    return found
      ? { ...found, known: true }
      : { id, name: shortId(id), kind: 'person', known: false }
  }

  /** Everyone who can be picked, by name: the members and the signed-in person. */
  const choices = computed(() => {
    const out = new Map<string, Actor>()
    for (const p of members.value) {
      out.set(p.id, { id: p.id, name: p.name, kind: p.kind === 'agent' ? 'agent' : 'person' })
    }
    if (self.value && !out.has(self.value.id)) out.set(self.value.id, self.value)
    return [...out.values()].sort((a, b) => a.name.localeCompare(b.name))
  })

  /** Every principal with a name, as a response's `principals` would list them. */
  const refs = computed((): PrincipalRef[] =>
    [...known.value.values()].map((a) => ({
      id: a.id,
      name: a.name,
      kind: a.kind === 'agent' ? 'agent' : 'user',
    })),
  )

  return { status, members, self, actor, choices, load, remember, named, refs }
}

export type Principals = ReturnType<typeof usePrincipals>
