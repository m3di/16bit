import type { Comment } from '@16bit/core'
import { describe, expect, it } from 'vitest'
import {
  commentDate,
  kindsToOffer,
  MAX_MENTION_OPTIONS,
  mentionOptions,
  pickerKey,
  principalLookup,
  reactionLabel,
  reactionPills,
  tombstoneText,
} from './comments.ts'
import type { Actor } from './value-types.ts'

describe('principalLookup', () => {
  const lookup = principalLookup([
    { id: 'sara', name: 'Sara', kind: 'user' },
    { id: 'qa-agent', name: 'qa-agent', kind: 'agent' },
  ])

  it('names people and agents from the response (D106)', () => {
    expect(lookup('sara')).toEqual({ id: 'sara', name: 'Sara', kind: 'person' })
    expect(lookup('qa-agent')).toEqual({ id: 'qa-agent', name: 'qa-agent', kind: 'agent' })
  })

  it('never invents a name for a principal the response does not name', () => {
    expect(lookup('7f3c9a21e4b04d6c')).toEqual({ id: '7f3c9a21e4b04d6c', kind: 'unknown' })
  })
})

describe('reactions', () => {
  it.each([
    ['agree', 2, 'Agree, 2 reactions'],
    ['agree', 1, 'Agree, 1 reaction'],
    ['seen', 1, 'Seen, 1 reaction'],
  ] as const)('names the %s pill with %i as "%s"', (kind, count, label) => {
    expect(reactionLabel(kind, count)).toBe(label)
  })

  it('makes one pill per kind in REACTION_KINDS order, pressed for the reader', () => {
    const reactions = [
      { kind: 'seen' as const, by: ['kofi'] },
      { kind: 'agree' as const, by: ['sara', 'kofi'] },
    ]
    expect(reactionPills(reactions, 'sara')).toEqual([
      { kind: 'agree', count: 2, pressed: true },
      { kind: 'seen', count: 1, pressed: false },
    ])
    expect(reactionPills(reactions, null).every((p) => !p.pressed)).toBe(true)
  })

  it('leaves out kinds nobody chose', () => {
    expect(reactionPills([{ kind: 'seen', by: [] }], 'sara')).toEqual([])
  })

  it('offers React only the kinds without a pill (Q6)', () => {
    expect(kindsToOffer([])).toEqual(['agree', 'seen'])
    expect(kindsToOffer([{ kind: 'agree', by: ['kofi'] }])).toEqual(['seen'])
    expect(
      kindsToOffer([
        { kind: 'agree', by: ['kofi'] },
        { kind: 'seen', by: ['sara'] },
      ]),
    ).toEqual([])
  })
})

describe('tombstoneText', () => {
  const comment: Comment = {
    id: 'c1',
    itemId: 'i1',
    hubId: 'h1',
    seq: 1,
    author: 'tomas',
    body: null,
    markdown: null,
    createdAt: '2026-11-19T08:00:00Z',
    deletedAt: '2026-11-19T09:00:00Z',
    deletedBy: 'tomas',
    reactions: [],
  }
  const name = (id: string) => ({ priya: 'Priya' })[id] ?? id

  it('says only that the author deleted it', () => {
    expect(tombstoneText(comment, name)).toBe('This comment was deleted.')
  })

  it('names a moderator who deleted someone else’s comment (D94)', () => {
    expect(tombstoneText({ ...comment, deletedBy: 'priya' }, name)).toBe(
      'This comment was deleted by Priya.',
    )
  })
})

describe('commentDate', () => {
  const now = new Date(2026, 10, 20, 16, 0)
  const at = (...args: [number, number, number, number?]) =>
    new Date(args[0], args[1], args[2], args[3] ?? 12).toISOString()

  it.each([
    [at(2026, 10, 20, 0), 'Today'],
    [at(2026, 10, 19, 23), 'Yesterday'],
    [at(2026, 10, 13), 'Nov 13'],
    [at(2026, 0, 2), 'Jan 2'],
    [at(2025, 11, 30), 'Dec 30, 2025'],
  ])('shows %s as %s', (iso, text) => {
    expect(commentDate(iso, now).text).toBe(text)
  })

  it('gives the full date and time as the title', () => {
    expect(commentDate(at(2026, 10, 13, 10), now).title).toMatch(/Nov 13, 2026/)
  })

  it('shows a value that is not a date as it is', () => {
    expect(commentDate('soon', now)).toEqual({ text: 'soon', title: 'soon' })
  })
})

describe('pickerKey', () => {
  it.each([
    [0, 3, 'ArrowDown', { kind: 'move', active: 1 }],
    [2, 3, 'ArrowDown', { kind: 'move', active: 0 }],
    [0, 3, 'ArrowUp', { kind: 'move', active: 2 }],
    [1, 3, 'ArrowUp', { kind: 'move', active: 0 }],
    [1, 3, 'Enter', { kind: 'choose' }],
    [1, 3, 'Tab', { kind: 'choose' }],
  ] as const)('from row %i of %i, %s gives %j', (active, count, key, move) => {
    expect(pickerKey(active, count, key)).toEqual(move)
  })

  it('leaves other keys, and every key with no rows, to the editor', () => {
    expect(pickerKey(0, 3, 'a')).toBeNull()
    expect(pickerKey(0, 3, 'Escape')).toBeNull()
    expect(pickerKey(0, 0, 'Enter')).toBeNull()
    expect(pickerKey(0, 0, 'ArrowDown')).toBeNull()
  })
})

describe('mentionOptions', () => {
  const people: Actor[] = [
    { id: 'p-sara', name: 'Sara', kind: 'person' },
    { id: 'p-tomas', name: 'Tomas', kind: 'person' },
    { id: 'p-rosa', name: 'Rosa', kind: 'person' },
    { id: 'qa-agent', name: 'qa-agent', kind: 'agent' },
  ]

  it('lists everyone by name for an empty query', () => {
    expect(mentionOptions(people, '').map((o) => o.id)).toEqual([
      'qa-agent',
      'p-rosa',
      'p-sara',
      'p-tomas',
    ])
  })

  it('puts names that start with the query before names that contain it, ignoring case', () => {
    expect(mentionOptions(people, 'SA').map((o) => o.id)).toEqual(['p-sara', 'p-rosa'])
  })

  it('matches IDs too', () => {
    expect(mentionOptions(people, 'p-tom').map((o) => o.id)).toEqual(['p-tomas'])
  })

  it('offers a typed ID as itself when nobody here matches it (Q5)', () => {
    expect(mentionOptions(people, ' deploy-agent ')).toEqual([
      { id: 'deploy-agent', kind: 'unknown' },
    ])
  })

  it('does not offer the typed ID while someone matches, or when it is no ID', () => {
    expect(mentionOptions(people, 'qa-agent')).toEqual([people[3]])
    expect(mentionOptions(people, '__proto__')).toEqual([])
    expect(mentionOptions(people, 'a.b')).toEqual([])
  })

  it(`shows at most ${String(MAX_MENTION_OPTIONS)} rows`, () => {
    const many = Array.from({ length: 20 }, (_, i): Actor => ({
      id: `a${String(i).padStart(2, '0')}`,
      name: `Agent ${String(i).padStart(2, '0')}`,
      kind: 'agent',
    }))
    expect(mentionOptions(many, '')).toHaveLength(MAX_MENTION_OPTIONS)
  })
})
