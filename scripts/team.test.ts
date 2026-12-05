import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { keyVariable, mergeKeys } from './build-hub-env.ts'
import { headersFor, roleFrom } from './build-hub-headers.ts'
import {
  backup,
  backupName,
  assertMainCheckout,
  BUILD_DIR,
  COMPOSE_FILE,
  composeArgs,
  ensureEnvTeam,
  keys,
  owner,
  restore,
  seed,
  shellQuote,
  StdinClosed,
  TeamError,
  up,
  type Io,
  type RunOptions,
} from './team.ts'

// The host side of the team stack (D89) with a fake command runner: which commands run, in which
// order, and what is refused. Nothing here starts Docker, git or gh.

const repo = fileURLToPath(new URL('..', import.meta.url))
const KEY = (c: string) => `16b_${c.repeat(43)}`

type Call = { command: string; args: string[]; options: RunOptions }
type Reply = Partial<{ code: number; stdout: string; file: string }>

/** A fake Io in a temporary root. `reply` answers each call; unmatched calls succeed silently. */
function fakeIo(
  reply: (call: Call) => Reply | undefined = () => undefined,
  answers: string[] = [],
): Io & { calls: Call[]; logs: string[]; text: () => string[] } {
  const root = mkdtempSync(join(tmpdir(), 'team-'))
  const calls: Call[] = []
  const logs: string[] = []
  return {
    root,
    calls,
    logs,
    interactive: true,
    now: () => new Date('2026-11-29T10:15:00.123Z'),
    log: (line) => logs.push(line),
    prompt: () => {
      const next = answers.shift()
      return next === undefined
        ? Promise.reject(new StdinClosed('no answer'))
        : Promise.resolve(next)
    },
    run(command, args, options = {}) {
      const call = { command, args, options }
      calls.push(call)
      const r = reply(call) ?? {}
      // By default a directory is a worktree of its own, clean, and at origin/main.
      if (command === 'git' && args.includes('--show-toplevel') && r.stdout === undefined) {
        r.stdout = `${args[1] ?? ''}\n`
      }
      // `git worktree add` checks out origin/main, compose file included.
      if (command === 'git' && args.includes('worktree') && args.includes('add') && !r.code) {
        const tree = args.at(-2) ?? ''
        mkdirSync(tree, { recursive: true })
        writeFileSync(join(tree, COMPOSE_FILE), 'name: 16bit-team\n')
      }
      if (options.stdoutFile !== undefined) writeFileSync(options.stdoutFile, r.file ?? '')
      return Promise.resolve({ code: r.code ?? 0, stdout: r.stdout ?? '' })
    },
    /** Each call as one line, with the compose prefix and the temp root shortened. */
    text: () =>
      calls.map((c) =>
        [c.command, ...c.args]
          .join(' ')
          .replace(composeArgs(root, []).join(' '), 'compose')
          .replaceAll(root, '<root>'),
      ),
  }
}

/** What `team:up` leaves: `.env.team` and the build worktree with its compose file. */
function ready(root: string): void {
  ensureEnvTeam(root)
  mkdirSync(join(root, BUILD_DIR), { recursive: true })
  writeFileSync(join(root, BUILD_DIR, COMPOSE_FILE), 'name: 16bit-team\n')
}

const isVolumeLs = (c: Call) => c.args[0] === 'volume'
const isBackup = (c: Call) => c.args.includes('src/team-db.ts') && c.args.includes('backup')
/** A stack with data whose backups work. */
const withData = (c: Call): Reply | undefined => {
  if (isVolumeLs(c)) return { stdout: 'abc\n' }
  if (isBackup(c)) return { file: 'PGDMP...' }
  if (c.args.includes('rev-parse') && c.args.includes('origin/main^{commit}')) {
    return { stdout: '0123456789abcdef\n' }
  }
  return undefined
}

describe('compose files', () => {
  const team = parse(readFileSync(join(repo, 'compose.team.yaml'), 'utf8'), { merge: true }) as {
    name: string
    services: Record<string, Record<string, unknown>>
    volumes: Record<string, unknown>
  }
  const dev = parse(readFileSync(join(repo, 'compose.yaml'), 'utf8'), {
    merge: true,
  }) as typeof team

  it('the team stack and the dev stack share no project, volume or port', () => {
    expect(team.name).toBe('16bit-team')
    expect(dev.name).toBe('16bit')
    expect(Object.keys(team.volumes)).toEqual(['team-db-data'])
    expect(Object.keys(team.volumes)).not.toEqual(expect.arrayContaining(Object.keys(dev.volumes)))
    const volumesOf = (file: typeof team) =>
      Object.values(file.services).flatMap((s) =>
        ((s['volumes'] as (string | { source: string })[] | undefined) ?? []).map((v) =>
          typeof v === 'string' ? v.split(':')[0] : v.source,
        ),
      )
    expect(volumesOf(team)).toEqual(['team-db-data', './backups/issues'])
    for (const v of volumesOf(dev)) expect(volumesOf(team)).not.toContain(v)
    // Published ports: only the app, on 127.0.0.1:8090; the database is not published.
    const ports = (file: typeof team) =>
      Object.entries(file.services).flatMap(([name, s]) =>
        ((s['ports'] as string[] | undefined) ?? []).map((p) => `${name} ${p}`),
      )
    expect(ports(team)).toEqual(['app 127.0.0.1:8090:3000'])
    expect(team.services['db']).not.toHaveProperty('ports')
    expect(ports(dev).some((p) => p.includes('8090'))).toBe(false)
  })

  it('the team stack uses its own database name and passwords, and no dev password', () => {
    const text = readFileSync(join(repo, 'compose.team.yaml'), 'utf8')
    const db = team.services['db']?.['environment'] as Record<string, string>
    expect(db['POSTGRES_DB']).toBe('sixteenbit_team')
    expect(db['POSTGRES_PASSWORD']).toMatch(/^\$\{TEAM_POSTGRES_PASSWORD:\?/)
    for (const s of Object.values(team.services)) {
      for (const url of Object.values(s['environment'] as Record<string, string>)) {
        if (url.startsWith('postgres://')) expect(url).toMatch(/@db:5432\/sixteenbit_team$/)
      }
      expect(s).not.toHaveProperty('env_file')
      expect(s['cpus']).toBe(2)
      expect(s['mem_limit']).toBe('3g')
    }
    expect(text).not.toContain('ALLOW_DEV_PASSWORD:')
    expect(text).not.toMatch(/sixteenbit:sixteenbit@/)
    // The issues folder only, read-only.
    expect(team.services['migrate']?.['volumes']).toEqual([
      expect.objectContaining({ source: './backups/issues', target: '/issues', read_only: true }),
    ])
    // Built only from the clean origin/main worktree `team:up` refreshes.
    expect(team.services['app']?.['build']).toEqual({ context: BUILD_DIR, target: 'team' })
  })

  it("every compose call uses the origin/main worktree's compose file and .env.team, never .env", () => {
    const args = composeArgs('/r', ['ps'])
    expect(args).toEqual([
      'compose',
      '--project-name',
      '16bit-team',
      // Relative paths in the file resolve against the main checkout.
      '--project-directory',
      '/r',
      // Not /r/compose.team.yaml: an edit in a checkout never reaches the team stack.
      '--file',
      `/r/${BUILD_DIR}/compose.team.yaml`,
      '--env-file',
      '/r/.env.team',
      'ps',
    ])
  })

  it('every command but team:up refuses before the build worktree has a compose file', async () => {
    const io = fakeIo(withData)
    ensureEnvTeam(io.root)
    await expect(backup(io)).rejects.toThrow(`no ${BUILD_DIR}/compose.team.yaml`)
    await expect(seed(io, ['--no-fetch'])).rejects.toThrow('run pnpm team:up first')
    await expect(keys(io, [])).rejects.toThrow('run pnpm team:up first')
    expect(io.calls).toEqual([])
  })
})

describe('the build worktree as team:up left it (#345)', () => {
  const isStatus = (c: Call) => c.command === 'git' && c.args.includes('status')
  const isAncestor = (c: Call) => c.command === 'git' && c.args.includes('--is-ancestor')
  const dump = (root: string) => {
    writeFileSync(join(root, 'old.dump'), 'PGDMP old')
    return join(root, 'old.dump')
  }
  /** Every command but team:up, each refused by `reply` before compose or gh runs. */
  const refusedEverywhere = async (reply: (c: Call) => Reply | undefined, message: string) => {
    const commands: ((io: Io) => Promise<unknown>)[] = [
      (io) => backup(io),
      (io) => restore(io, dump(io.root)),
      (io) => owner(io, ['me@example.test']),
      (io) => seed(io, []),
      (io) => keys(io, []),
    ]
    for (const command of commands) {
      const io = fakeIo((c) => reply(c) ?? withData(c), ['x', 'x'])
      ready(io.root)
      await expect(command(io)).rejects.toThrow(message)
      expect(io.calls.every((c) => c.command === 'git')).toBe(true)
    }
  }

  it('checks the worktree, its status and that origin/main has its HEAD, without fetching', async () => {
    const io = fakeIo(withData)
    ready(io.root)
    await backup(io)
    expect(io.text().slice(0, 3)).toEqual([
      `git -C <root>/${BUILD_DIR} rev-parse --show-toplevel`,
      `git -C <root>/${BUILD_DIR} status --porcelain`,
      `git -C <root>/${BUILD_DIR} merge-base --is-ancestor HEAD refs/remotes/origin/main`,
    ])
    expect(io.text().some((t) => t.includes('fetch'))).toBe(false)
  })

  it('refuses a modified or untracked file, naming it', async () => {
    await refusedEverywhere(
      (c) =>
        isStatus(c) ? { stdout: ' M compose.team.yaml\n?? compose.override.yaml\n' } : undefined,
      `${BUILD_DIR} has changes origin/main does not ( M compose.team.yaml; ?? compose.override.yaml)`,
    )
  })

  it('refuses a HEAD origin/main does not have', async () => {
    await refusedEverywhere(
      (c) => (isAncestor(c) ? { code: 1 } : undefined),
      new TeamError(
        `${BUILD_DIR} is at a commit origin/main does not have; nothing was run. ` +
          'pnpm team:up resets it to origin/main',
      ).message,
    )
  })

  it('refuses when origin/main is missing or git fails', async () => {
    await refusedEverywhere(
      (c) => (isAncestor(c) ? { code: 128 } : undefined),
      'origin/main does not have (git merge-base exit 128)',
    )
    await refusedEverywhere(
      (c) => (isStatus(c) ? { code: 128 } : undefined),
      `git status in ${BUILD_DIR} failed`,
    )
  })

  it('refuses a directory that is not a worktree of its own', async () => {
    await refusedEverywhere(
      (c) => (c.args.includes('--show-toplevel') ? { stdout: '/\n' } : undefined),
      `${BUILD_DIR} is not a worktree of its own`,
    )
  })
})

describe('the main checkout only', () => {
  const answering = (gitDir: string, commonDir: string) =>
    fakeIo((c) =>
      c.args.includes('--git-common-dir') ? { stdout: `${gitDir}\n${commonDir}\n` } : undefined,
    )

  it('runs in the main checkout', async () => {
    await assertMainCheckout(answering('/repo/.git', '/repo/.git'))
  })

  it('refuses a worktree, which would make its own .env.team and drive the same project', async () => {
    const io = answering('/repo/.git/worktrees/agent-1', '/repo/.git')
    await expect(assertMainCheckout(io)).rejects.toThrow('from the main checkout')
    expect(io.text()).toEqual([
      'git -C <root> rev-parse --path-format=absolute --git-dir --git-common-dir',
    ])
  })
})

describe('team:up', () => {
  it('builds a clean detached worktree of origin/main, backs up, then builds and starts', async () => {
    const io = fakeIo(withData)
    await up(io)
    expect(io.text()).toEqual([
      'git -C <root> fetch --quiet origin main',
      'git -C <root> rev-parse --verify origin/main^{commit}',
      'git -C <root> worktree prune',
      `git -C <root> worktree add --quiet --detach <root>/${BUILD_DIR} 0123456789abcdef`,
      expect.stringMatching(/^docker volume ls/),
      // The backup checks the worktree just made, as every command but team:up does.
      `git -C <root>/${BUILD_DIR} rev-parse --show-toplevel`,
      `git -C <root>/${BUILD_DIR} status --porcelain`,
      `git -C <root>/${BUILD_DIR} merge-base --is-ancestor HEAD refs/remotes/origin/main`,
      expect.stringMatching(/^docker volume ls/),
      'docker compose up --detach --wait db',
      'docker compose run --rm -T migrate node src/team-db.ts backup',
      'docker compose build app',
      'docker compose up --detach --wait --wait-timeout 180',
    ])
    expect(existsSync(join(io.root, 'backups', 'team-20261129T101500Z.dump'))).toBe(true)
    expect(statSync(join(io.root, '.env.team')).mode & 0o777).toBe(0o600)
    expect(readFileSync(join(io.root, '.env.team'), 'utf8')).toMatch(
      /TEAM_POSTGRES_PASSWORD=[0-9a-f]{48}\nTEAM_API_PASSWORD=[0-9a-f]{48}\n/,
    )
  })

  it('refreshes an existing build worktree to origin/main, discarding anything in it', async () => {
    const io = fakeIo((c) => {
      if (c.args.includes('--show-toplevel')) return { stdout: join(io.root, BUILD_DIR) }
      return withData(c)
    })
    mkdirSync(join(io.root, BUILD_DIR), { recursive: true })
    writeFileSync(join(io.root, BUILD_DIR, COMPOSE_FILE), 'name: 16bit-team\n')
    await up(io)
    expect(io.text().slice(2, 5)).toEqual([
      `git -C <root>/${BUILD_DIR} rev-parse --show-toplevel`,
      `git -C <root>/${BUILD_DIR} checkout --quiet --detach --force 0123456789abcdef`,
      `git -C <root>/${BUILD_DIR} clean --quiet -ffdx`,
    ])
  })

  it('refuses to rebuild when the backup fails', async () => {
    for (const failure of [{ code: 1 }, { file: 'not a dump' }]) {
      const io = fakeIo((c) => (isBackup(c) ? failure : withData(c)))
      await expect(up(io)).rejects.toThrow('no backup, no rebuild')
      expect(io.text().some((t) => t.startsWith('docker compose build'))).toBe(false)
      expect(io.text().some((t) => t.includes('up --detach --wait --wait-timeout'))).toBe(false)
      expect(existsSync(join(io.root, 'backups'))).toBe(true)
      // No partial file is left behind as if it were a backup.
      expect(readdirSync(join(io.root, 'backups')).sort()).toEqual(['issues'])
    }
  })

  it('needs no backup on the first run, when there is no team database yet', async () => {
    const io = fakeIo((c) => (isVolumeLs(c) ? { stdout: '' } : withData(c)))
    await up(io)
    expect(io.calls.some(isBackup)).toBe(false)
    expect(io.text().at(-1)).toBe('docker compose up --detach --wait --wait-timeout 180')
  })

  it('refuses to start when origin/main has no compose file', async () => {
    const io = fakeIo((c) => {
      if (c.args.includes('--show-toplevel')) return { stdout: join(io.root, BUILD_DIR) }
      return withData(c)
    })
    mkdirSync(join(io.root, BUILD_DIR), { recursive: true })
    await expect(up(io)).rejects.toThrow('origin/main has no compose.team.yaml')
    expect(io.calls.some((c) => c.command === 'docker')).toBe(false)
  })

  it('stops when git cannot fetch origin/main', async () => {
    const io = fakeIo((c) => (c.args.includes('fetch') ? { code: 128 } : withData(c)))
    await expect(up(io)).rejects.toThrow('git fetch origin main failed')
    expect(io.calls).toHaveLength(1)
  })
})

describe('team:backup', () => {
  it('writes a custom-format dump to backups/, named by the time', async () => {
    const io = fakeIo(withData)
    ready(io.root)
    const file = await backup(io)
    expect(file).toBe(join(io.root, 'backups', backupName(io.now())))
    expect(readFileSync(file, 'utf8')).toBe('PGDMP...')
    expect(statSync(file).mode & 0o777).toBe(0o600)
  })

  it('never overwrites a backup of the same second', async () => {
    const io = fakeIo(withData)
    ready(io.root)
    const file = await backup(io)
    writeFileSync(file, 'PGDMP first')
    await expect(backup(io)).rejects.toThrow('exists already')
    expect(readFileSync(file, 'utf8')).toBe('PGDMP first')
  })

  it('refuses without a team database', async () => {
    const io = fakeIo((c) => (isVolumeLs(c) ? { stdout: '' } : undefined))
    ready(io.root)
    await expect(backup(io)).rejects.toThrow('no database yet')
  })

  it('refuses without .env.team, so it never falls back to the dev settings', async () => {
    const io = fakeIo(withData)
    await expect(backup(io)).rejects.toThrow('no .env.team')
    expect(io.calls).toEqual([])
  })
})

describe('team:restore', () => {
  const dumpIn = (root: string) => {
    const file = join(root, 'old.dump')
    writeFileSync(file, 'PGDMP old')
    return file
  }
  const named = (c: Call) =>
    c.args.includes('workspace-name') ? { stdout: '16bit.info team\n' } : withData(c)

  it('asks for the workspace name, backs up, then restores and migrates', async () => {
    const io = fakeIo(named, ['16bit.info team'])
    ready(io.root)
    await restore(io, dumpIn(io.root))
    const text = io.text().filter((t) => !t.startsWith('docker volume') && !t.startsWith('git '))
    expect(text).toEqual([
      'docker compose run --rm -T migrate node src/team-db.ts workspace-name',
      'docker compose up --detach --wait db',
      'docker compose run --rm -T migrate node src/team-db.ts backup',
      'docker compose stop app',
      'docker compose run --rm -T migrate node src/team-db.ts restore',
      'docker compose run --rm -T migrate',
      'docker compose up --detach --wait --no-build app',
    ])
    expect(io.calls.find((c) => c.args.includes('restore'))?.options.stdinFile).toBe(
      join(io.root, 'old.dump'),
    )
  })

  it('changes nothing when the name typed is wrong', async () => {
    const io = fakeIo(named, ['team'])
    ready(io.root)
    await expect(restore(io, dumpIn(io.root))).rejects.toThrow('the name does not match')
    expect(io.calls.some(isBackup)).toBe(false)
    expect(io.calls.some((c) => c.args.includes('restore') || c.args.includes('stop'))).toBe(false)
  })

  it('changes nothing when the fresh backup fails', async () => {
    const io = fakeIo((c) => (isBackup(c) ? { code: 1 } : named(c)), ['16bit.info team'])
    ready(io.root)
    await expect(restore(io, dumpIn(io.root))).rejects.toThrow('no backup, no restore')
    expect(io.calls.some((c) => c.args.includes('restore') || c.args.includes('stop'))).toBe(false)
  })

  it('names the fresh backup to restore from when pg_restore fails', async () => {
    const io = fakeIo(
      (c) =>
        c.args.includes('restore') && c.args.includes('src/team-db.ts') ? { code: 1 } : named(c),
      ['16bit.info team'],
    )
    ready(io.root)
    const fresh = join(io.root, 'backups', backupName(io.now()))
    await expect(restore(io, dumpIn(io.root))).rejects.toThrow(
      `the app is stopped. The data from before this restore is in ${fresh}: pnpm team:restore ${fresh}`,
    )
    expect(existsSync(fresh)).toBe(true)
    // Nothing runs after the failed restore.
    expect(io.text().at(-1)).toBe('docker compose run --rm -T migrate node src/team-db.ts restore')
  })

  it('refuses before any backup or change when stdin ends before the name', async () => {
    const io = { ...fakeIo(named, []), interactive: false }
    ready(io.root)
    const file = dumpIn(io.root)
    await expect(restore(io, file)).rejects.toThrow(
      new TeamError(
        'stdin ended before the workspace name was typed; nothing was deleted or restored. Run it ' +
          `in a terminal, or pipe the name in: echo '16bit.info team' | node scripts/team.ts ` +
          `restore '${file}'`,
      ),
    )
    expect(io.calls.some(isBackup)).toBe(false)
    expect(io.calls.some((c) => c.args.includes('restore') || c.args.includes('stop'))).toBe(false)
    expect(existsSync(join(io.root, 'backups'))).toBe(false)
  })

  it('quotes the suggested command for the shell', () => {
    expect(shellQuote("it's here")).toBe(`'it'\\''s here'`)
  })

  it('takes a piped name without a terminal', async () => {
    const io = { ...fakeIo(named, ['16bit.info team']), interactive: false }
    ready(io.root)
    await restore(io, dumpIn(io.root))
    expect(io.text().at(-1)).toBe('docker compose up --detach --wait --no-build app')
  })

  it('changes nothing when a piped name is wrong', async () => {
    const io = { ...fakeIo(named, ['wrong name']), interactive: false }
    ready(io.root)
    await expect(restore(io, dumpIn(io.root))).rejects.toThrow('the name does not match')
    expect(io.calls.some(isBackup)).toBe(false)
    expect(io.calls.some((c) => c.args.includes('restore') || c.args.includes('stop'))).toBe(false)
  })

  it('refuses a file that is not a dump', async () => {
    const io = fakeIo(named, ['16bit.info team'])
    ready(io.root)
    writeFileSync(join(io.root, 'x.sql'), 'SELECT 1')
    await expect(restore(io, join(io.root, 'x.sql'))).rejects.toThrow('not a pg_dump')
    expect(io.calls).toEqual([])
  })
})

describe('team:owner', () => {
  it('prompts twice and sends the password on stdin only', async () => {
    const io = fakeIo(withData, ['a long password', 'a long password'])
    ready(io.root)
    await owner(io, ['me@example.test', '--name', 'Me'])
    const call = io.calls.at(-1)
    expect(call?.args.slice(-5)).toEqual([
      'node',
      'src/team-owner.ts',
      'me@example.test',
      '--name',
      'Me',
    ])
    expect(call?.args.join(' ')).not.toContain('a long password')
    expect(call?.options.input).toBe('a long password\n')
  })

  it('changes nothing when the two passwords differ', async () => {
    const io = fakeIo(withData, ['one password', 'another one'])
    ready(io.root)
    await expect(owner(io, ['me@example.test'])).rejects.toThrow('do not match')
    expect(io.calls.some((c) => c.args.includes('src/team-owner.ts'))).toBe(false)
  })

  it('refuses up front when stdin is not a terminal', async () => {
    const io = { ...fakeIo(withData, ['a long password', 'a long password']), interactive: false }
    ready(io.root)
    await expect(owner(io, ['me@example.test'])).rejects.toThrow(
      new TeamError('run this in a terminal: node scripts/team.ts owner me@example.test'),
    )
    expect(io.calls).toEqual([])
  })
})

describe('team:seed', () => {
  it('fetches open issues with gh on the host, then seeds in the container', async () => {
    const io = fakeIo((c) => (c.command === 'gh' ? { stdout: '[{"number":1}]' } : withData(c)))
    ready(io.root)
    await seed(io, ['--dry-run'])
    expect(
      io.text().filter((t) => !t.startsWith('git ') && !t.startsWith('docker volume')),
    ).toEqual([
      'gh issue list --state open --limit 1000 --json number,title,state,url,labels,milestone,body',
      'docker compose run --rm -T migrate node src/team-seed.ts --dry-run',
    ])
    expect(readFileSync(join(io.root, 'backups/issues/issues.json'), 'utf8')).toBe('[{"number":1}]')
    // Readable by the container's own user, whatever the umask (CI runs with 077).
    expect(statSync(join(io.root, 'backups/issues/issues.json')).mode & 0o777).toBe(0o644)
    expect(statSync(join(io.root, 'backups/issues')).mode & 0o777).toBe(0o755)
  })

  it('stops before the container when gh output is not a list', async () => {
    const io = fakeIo((c) => (c.command === 'gh' ? { stdout: 'oops' } : withData(c)))
    ready(io.root)
    await expect(seed(io, [])).rejects.toThrow('not a list of issues')
    expect(io.calls.some((c) => c.args.includes('src/team-seed.ts'))).toBe(false)
  })
})

describe('build-hub:keys', () => {
  it('writes the new keys to .env.build-hub (0600), keeping the other roles', async () => {
    const io = fakeIo((c) =>
      c.args.includes('src/team-keys.ts')
        ? { stdout: JSON.stringify({ qa: KEY('b') }) }
        : withData(c),
    )
    ready(io.root)
    writeFileSync(
      join(io.root, '.env.build-hub'),
      `# mine\nBUILD_HUB_KEY_LEAD=${KEY('a')}\nBUILD_HUB_KEY_QA=${KEY('z')}\n`,
    )
    await keys(io, ['qa'])
    const file = join(io.root, '.env.build-hub')
    expect(readFileSync(file, 'utf8')).toBe(
      `# mine\nBUILD_HUB_KEY_LEAD=${KEY('a')}\nBUILD_HUB_KEY_QA=${KEY('b')}\n`,
    )
    expect(statSync(file).mode & 0o777).toBe(0o600)
    // The secret never reaches the log.
    expect(io.logs.join('\n')).not.toContain(KEY('b'))
  })

  it('refuses an unknown role and output that is not a key', async () => {
    const io = fakeIo((c) =>
      c.args.includes('src/team-keys.ts') ? { stdout: '{"qa":"oops"}' } : withData(c),
    )
    ready(io.root)
    await expect(keys(io, ['astronaut'])).rejects.toThrow('unknown role')
    await expect(keys(io, [])).rejects.toThrow('not a role key')
    expect(existsSync(join(io.root, '.env.build-hub'))).toBe(false)
  })

  it('says the rotated keys are lost when .env.build-hub cannot be written', async () => {
    const io = fakeIo((c) =>
      c.args.includes('src/team-keys.ts')
        ? { stdout: JSON.stringify({ qa: KEY('b') }) }
        : withData(c),
    )
    ready(io.root)
    // A directory where the file should be.
    mkdirSync(join(io.root, '.env.build-hub'))
    await expect(keys(io, ['qa'])).rejects.toThrow(
      /the keys were rotated, but \.env\.build-hub could not be written .*Run pnpm build-hub:keys qa again/,
    )
  })
})

describe('the headersHelper', () => {
  const env = mergeKeys('', { backend: KEY('c'), 'design-system': KEY('d') })

  it("prints only the role's own Authorization header", () => {
    expect(headersFor('backend', env)).toEqual({ Authorization: `Bearer ${KEY('c')}` })
    expect(headersFor('design-system', env)).toEqual({ Authorization: `Bearer ${KEY('d')}` })
    expect(keyVariable('design-system')).toBe('BUILD_HUB_KEY_DESIGN_SYSTEM')
  })

  it('refuses a missing key, a malformed one and an unknown role, without echoing a key', () => {
    expect(() => headersFor('qa', env)).toThrow('has no BUILD_HUB_KEY_QA')
    expect(() => headersFor('qa', 'BUILD_HUB_KEY_QA=nope')).toThrow('not an agent key')
    expect(() => headersFor('lead; rm', env)).toThrow('unknown role')
  })

  it('takes the role from its argument, else from the server name', () => {
    expect(roleFrom(['qa'], {})).toBe('qa')
    expect(roleFrom(['lead'], { CLAUDE_CODE_MCP_SERVER_NAME: 'build-lead' })).toBe('lead')
    expect(roleFrom([], { CLAUDE_CODE_MCP_SERVER_NAME: 'build-lead' })).toBe('lead')
    expect(roleFrom([], {})).toBeUndefined()
  })

  it('refuses when the argument and the server name disagree', () => {
    expect(() => roleFrom(['qa'], { CLAUDE_CODE_MCP_SERVER_NAME: 'build-lead' })).toThrow(
      'does not match the server name "build-lead"',
    )
  })
})
