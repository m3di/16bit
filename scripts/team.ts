// The team stack (D89): the team's working hub, in its own compose project apart from the dev
// stack. Host side of `pnpm team:*` and `pnpm build-hub:keys`; everything that touches the
// database runs in the team `migrate` container, which checks it is on sixteenbit_team.
//
//   pnpm team:up               fetch origin/main into a clean detached worktree, back up, build, start
//   pnpm team:backup           pg_dump -Fc of the whole team database into backups/
//   pnpm team:restore <file>   replace the team data with a backup (asks for the workspace name)
//   pnpm team:owner <email>    the maintainer's account, owner of the `team` workspace
//   pnpm team:seed [--dry-run] [--no-fetch]   open issues (gh, on the host) into the Build hub
//   pnpm build-hub:keys [role ...]            create or rotate the role keys into .env.build-hub
//
// Never reads the dev `.env`: compose gets `--env-file .env.team`, and nothing here loads env files.
// Node built-ins only, so it runs before `pnpm install` and in CI without it.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { createInterface, type Interface } from 'node:readline'
import { Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { AGENT_SECRET, BUILD_HUB_ENV_FILE, BUILD_HUB_ROLES, mergeKeys } from './build-hub-env.ts'
import { isMain } from './is-main.ts'

export const PROJECT = '16bit-team'
export const COMPOSE_FILE = 'compose.team.yaml'
export const ENV_FILE = '.env.team'
export const VOLUME = 'team-db-data'
export const BUILD_DIR = '.worktrees/team-build'
export const BACKUP_DIR = 'backups'
export const ISSUES_DIR = 'backups/issues'
export const ISSUES_FILE = 'issues.json'
export const TEAM_URL = 'http://127.0.0.1:8090'
/** Upper bound on issues read per run. Hitting it is reported, never silently truncated. */
export const ISSUE_LIMIT = 1000
/** Same as `GH_FIELDS` in apps/api/src/team/build-hub.ts (a test checks). */
export const GH_FIELDS = 'number,title,state,url,labels,milestone,body'

export class TeamError extends Error {}

/** `Io.prompt` found stdin at its end (closed, or a pipe with no more lines) before a line came. */
export class StdinClosed extends TeamError {}

export interface RunOptions {
  /** Written to the command's stdin. */
  input?: string
  /** Streamed to the command's stdin. */
  stdinFile?: string
  /** Collect stdout instead of showing it. */
  capture?: boolean
  /** Write stdout to this file (mode 0600). */
  stdoutFile?: string
}

export interface Io {
  root: string
  run(
    command: string,
    args: string[],
    options?: RunOptions,
  ): Promise<{ code: number; stdout: string }>
  prompt(question: string, hidden?: boolean): Promise<string>
  /** Whether stdin is a terminal, so a hidden prompt can be typed into. */
  interactive: boolean
  log(line: string): void
  now(): Date
}

// ----------------------------------------------------------------------------------------
// Helpers

/**
 * The compose file is the build worktree's, at origin/main like the image, so an edit in a
 * checkout can't reach the team stack. Relative paths in it resolve against the main checkout
 * (`--project-directory`), where `.env.team`, `backups/` and the worktree live.
 */
export function composeArgs(root: string, args: string[]): string[] {
  return [
    'compose',
    '--project-name',
    PROJECT,
    '--project-directory',
    root,
    '--file',
    join(root, BUILD_DIR, COMPOSE_FILE),
    '--env-file',
    join(root, ENV_FILE),
    ...args,
  ]
}

/**
 * Refuses to run anywhere but the main checkout: from another worktree the script would make a
 * second `.env.team` and drive the same `16bit-team` project with it.
 */
export async function assertMainCheckout(io: Io): Promise<void> {
  const out = await must(
    'git rev-parse',
    io.run(
      'git',
      ['-C', io.root, 'rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'],
      { capture: true },
    ),
  )
  const [gitDir, commonDir] = out.trim().split('\n')
  if (!gitDir || gitDir !== commonDir) {
    throw new TeamError(
      'run the team commands from the main checkout, not from a worktree (D89): ' +
        `${io.root} is a worktree of ${commonDir ?? '?'}`,
    )
  }
}

const compose = (io: Io, args: string[], options?: RunOptions) =>
  io.run('docker', composeArgs(io.root, args), options)

/** `docker compose run` in the team `migrate` container, without a TTY. */
const inMigrate = (io: Io, args: string[], options?: RunOptions) =>
  compose(io, ['run', '--rm', '-T', 'migrate', ...args], options)

async function must(
  what: string,
  result: Promise<{ code: number; stdout: string }>,
): Promise<string> {
  const { code, stdout } = await result
  if (code !== 0) throw new TeamError(`${what} failed (exit ${String(code)})`)
  return stdout
}

/** Creates `.env.team` with fresh random passwords when it is missing. True if it did. */
export function ensureEnvTeam(root: string): boolean {
  const file = join(root, ENV_FILE)
  if (existsSync(file)) return false
  const secret = () => randomBytes(24).toString('hex')
  writeFileSync(
    file,
    [
      '# The team stack’s own database passwords (D89). Made by `pnpm team:up`; never commit it.',
      `TEAM_POSTGRES_PASSWORD=${secret()}`,
      `TEAM_API_PASSWORD=${secret()}`,
      '',
    ].join('\n'),
    { mode: 0o600 },
  )
  return true
}

/**
 * `.env.team` and the build worktree as `team:up` leaves it: every command but `team:up` runs
 * compose with that worktree's compose file, so it must still be what origin/main had (#345).
 */
async function requireTeamUp(io: Io): Promise<void> {
  if (!existsSync(join(io.root, ENV_FILE))) {
    throw new TeamError(`no ${ENV_FILE}; start the team stack with pnpm team:up first`)
  }
  if (!existsSync(join(io.root, BUILD_DIR, COMPOSE_FILE))) {
    throw new TeamError(`no ${join(BUILD_DIR, COMPOSE_FILE)}; run pnpm team:up first`)
  }
  await assertBuildTree(io)
}

/** Refuses when `dir` is not the top of a git worktree, so git there can't reach another tree. */
async function assertOwnWorktree(io: Io, dir: string): Promise<void> {
  const top = (
    await must(
      `git in ${BUILD_DIR}`,
      io.run('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { capture: true }),
    )
  ).trim()
  if (realpathSync(top) !== realpathSync(dir)) {
    throw new TeamError(`${BUILD_DIR} is not a worktree of its own; move it away and run again`)
  }
}

/**
 * The build worktree is unchanged (`git status --porcelain` empty) and at a commit of
 * origin/main as last fetched; nothing is fetched here. HEAD may be behind origin/main: it is
 * then the commit `team:up` built the running image from, so its compose file matches that
 * image, and a `git fetch` alone does not stop `team:backup`. A commit origin/main never had,
 * or no origin/main at all, is refused.
 */
export async function assertBuildTree(io: Io): Promise<void> {
  const tree = join(io.root, BUILD_DIR)
  await assertOwnWorktree(io, tree)
  const changes = await must(
    `git status in ${BUILD_DIR}`,
    io.run('git', ['-C', tree, 'status', '--porcelain'], { capture: true }),
  )
  if (changes.trim() !== '') {
    const shown = changes.trimEnd().split('\n').slice(0, 5).join('; ')
    throw new TeamError(
      `${BUILD_DIR} has changes origin/main does not (${shown}); nothing was run. ` +
        'pnpm team:up resets it to origin/main, discarding them',
    )
  }
  const { code } = await io.run('git', [
    '-C',
    tree,
    'merge-base',
    '--is-ancestor',
    'HEAD',
    'refs/remotes/origin/main',
  ])
  // 1 is "not an ancestor"; any other failure (no origin/main, a broken HEAD) is refused too.
  if (code !== 0) {
    throw new TeamError(
      `${BUILD_DIR} is at a commit origin/main does not have` +
        (code === 1 ? '' : ` (git merge-base exit ${String(code)})`) +
        '; nothing was run. pnpm team:up resets it to origin/main',
    )
  }
}

/** Whether the team database's volume exists (by compose's labels, not by name). */
export async function teamVolumeExists(io: Io): Promise<boolean> {
  const out = await must(
    'docker volume ls',
    io.run(
      'docker',
      [
        'volume',
        'ls',
        '--quiet',
        '--filter',
        `label=com.docker.compose.project=${PROJECT}`,
        '--filter',
        `label=com.docker.compose.volume=${VOLUME}`,
      ],
      { capture: true },
    ),
  )
  return out.trim() !== ''
}

async function requireVolume(io: Io): Promise<void> {
  if (!(await teamVolumeExists(io))) {
    throw new TeamError('the team stack has no database yet; run pnpm team:up first')
  }
}

/** A custom-format dump starts with these bytes. */
const DUMP_MAGIC = 'PGDMP'

export function isDump(file: string): boolean {
  let fd: number | undefined
  try {
    fd = openSync(file, 'r')
    const head = Buffer.alloc(DUMP_MAGIC.length)
    return readSync(fd, head, 0, head.length, 0) === head.length && head.toString() === DUMP_MAGIC
  } catch {
    return false
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** `team-20261129T101500Z.dump` */
export const backupName = (at: Date): string =>
  `team-${at
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z')}.dump`

// ----------------------------------------------------------------------------------------
// Commands

/** `pnpm team:backup`. Returns the file. Throws, leaving no file behind, unless it is a dump. */
export async function backup(io: Io): Promise<string> {
  await requireTeamUp(io)
  await requireVolume(io)
  mkdirSync(join(io.root, BACKUP_DIR), { recursive: true })
  const file = join(io.root, BACKUP_DIR, backupName(io.now()))
  const partial = `${file}.partial`
  // Never over another backup: names go to the second.
  if (existsSync(file)) throw new TeamError(`${file} exists already; try again in a second`)
  try {
    await must('starting the team database', compose(io, ['up', '--detach', '--wait', 'db']))
    await must(
      'pg_dump',
      inMigrate(io, ['node', 'src/team-db.ts', 'backup'], { stdoutFile: partial }),
    )
    if (!isDump(partial)) throw new TeamError('pg_dump wrote no custom-format dump')
    // It holds key hashes and sessions.
    chmodSync(partial, 0o600)
    renameSync(partial, file)
  } finally {
    rmSync(partial, { force: true })
  }
  io.log(`team:backup: ${file}`)
  return file
}

/** `pnpm team:up`. Fails closed: when there is data and the backup fails, nothing is rebuilt. */
export async function up(io: Io): Promise<void> {
  if (ensureEnvTeam(io.root)) io.log(`team:up: created ${ENV_FILE} with new passwords`)
  mkdirSync(join(io.root, ISSUES_DIR), { recursive: true })

  // Only ever origin/main, never the checkout this runs in (D89).
  const git = (args: string[], options?: RunOptions) => io.run('git', args, options)
  await must('git fetch origin main', git(['-C', io.root, 'fetch', '--quiet', 'origin', 'main']))
  const commit = (
    await must(
      'git rev-parse origin/main',
      git(['-C', io.root, 'rev-parse', '--verify', 'origin/main^{commit}'], { capture: true }),
    )
  ).trim()
  const tree = join(io.root, BUILD_DIR)
  if (existsSync(tree)) {
    await assertOwnWorktree(io, tree)
    await must(
      'git checkout',
      git(['-C', tree, 'checkout', '--quiet', '--detach', '--force', commit]),
    )
    await must('git clean', git(['-C', tree, 'clean', '--quiet', '-ffdx']))
  } else {
    await must('git worktree prune', git(['-C', io.root, 'worktree', 'prune']))
    await must(
      'git worktree add',
      git(['-C', io.root, 'worktree', 'add', '--quiet', '--detach', tree, commit]),
    )
  }
  if (!existsSync(join(tree, COMPOSE_FILE))) {
    throw new TeamError(`origin/main has no ${COMPOSE_FILE}; nothing to start`)
  }
  io.log(`team:up: building origin/main at ${commit.slice(0, 12)}`)

  if (await teamVolumeExists(io)) {
    try {
      await backup(io)
    } catch (error) {
      throw new TeamError(`no backup, no rebuild: ${(error as Error).message}`)
    }
  }
  await must('docker compose build', compose(io, ['build', 'app']))
  await must(
    'docker compose up',
    compose(io, ['up', '--detach', '--wait', '--wait-timeout', '180']),
  )
  io.log(`team:up: the team stack runs on ${TEAM_URL} (origin/main ${commit.slice(0, 12)})`)
  io.log('team:up: first time? pnpm team:owner <email>, pnpm team:seed, then pnpm build-hub:keys')
}

/** `text` as one POSIX shell word, so a suggested command can be pasted as it is. */
export function shellQuote(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`
}

/**
 * `pnpm team:restore <file>`: deletes the team data and puts the backup's in its place. Only on
 * the maintainer's yes (D89): the workspace name must be typed, and a fresh backup is taken
 * first; without one, nothing is changed.
 */
export async function restore(io: Io, file: string | undefined): Promise<void> {
  if (!file) throw new TeamError('usage: pnpm team:restore <backup file>')
  const dump = resolve(file)
  if (!isDump(dump)) throw new TeamError(`${file} is not a pg_dump custom-format backup`)
  await requireTeamUp(io)
  const hadData = await teamVolumeExists(io)
  if (!hadData) {
    await must('starting the team database', compose(io, ['up', '--detach', '--wait', 'db']))
    await must('migrations', compose(io, ['run', '--rm', '-T', 'migrate']))
  }
  const name = (
    await must(
      'reading the workspace name',
      inMigrate(io, ['node', 'src/team-db.ts', 'workspace-name'], { capture: true }),
    )
  ).trim()
  io.log(`team:restore: this deletes ALL data of the team stack and restores ${basename(dump)}.`)
  // Nothing is backed up, stopped or deleted before this answer. A piped name is fine (CI does
  // that); stdin that ends first (Claude Code's `!` prompt) is refused with what to do instead.
  let answer: string
  try {
    answer = await io.prompt(`Type the workspace name (${name}) to go ahead: `)
  } catch (error) {
    if (!(error instanceof StdinClosed)) throw error
    throw new TeamError(
      'stdin ended before the workspace name was typed; nothing was deleted or restored. Run it ' +
        `in a terminal, or pipe the name in: echo ${shellQuote(name)} | node scripts/team.ts ` +
        `restore ${shellQuote(file)}`,
    )
  }
  if (answer.trim() !== name) throw new TeamError('the name does not match; nothing was changed')

  let fresh: string | undefined
  if (hadData) {
    try {
      fresh = await backup(io)
    } catch (error) {
      throw new TeamError(`no backup, no restore: ${(error as Error).message}`)
    }
  }
  await must('stopping the app', compose(io, ['stop', 'app']))
  const restored = await inMigrate(io, ['node', 'src/team-db.ts', 'restore'], {
    stdinFile: dump,
  })
  if (restored.code !== 0) {
    throw new TeamError(
      `pg_restore failed (exit ${String(restored.code)}); the team database may be empty and ` +
        'the app is stopped. ' +
        (fresh
          ? `The data from before this restore is in ${fresh}: pnpm team:restore ${fresh}`
          : 'There was no data before this restore.'),
    )
  }
  // A backup from before a migration is brought up to date.
  await must('migrations', compose(io, ['run', '--rm', '-T', 'migrate']))
  await must('starting the app', compose(io, ['up', '--detach', '--wait', '--no-build', 'app']))
  io.log(`team:restore: restored ${basename(dump)}; the team stack runs on ${TEAM_URL}`)
}

/** `pnpm team:owner <email> [--name <name>]`. The password is typed here, sent on stdin. */
export async function owner(io: Io, args: string[]): Promise<void> {
  // Piped or closed stdin (Claude Code's `!` prompt, CI) can't take a hidden password: say so
  // before anything runs, rather than fail at the prompt with "stdin was closed".
  if (!io.interactive) {
    const shown = args.length > 0 ? args.join(' ') : '<email>'
    throw new TeamError(`run this in a terminal: node scripts/team.ts owner ${shown}`)
  }
  await requireTeamUp(io)
  const nameAt = args.indexOf('--name')
  const name = nameAt >= 0 ? args[nameAt + 1] : undefined
  const email = args.find((a, i) => !a.startsWith('--') && (nameAt < 0 || i !== nameAt + 1))
  if (!email) throw new TeamError('usage: pnpm team:owner <email> [--name <name>]')
  await requireVolume(io)
  const password = await io.prompt(`Password for ${email}: `, true)
  const again = await io.prompt('Type it again: ', true)
  if (password !== again) throw new TeamError('the passwords do not match; nothing was changed')
  await must(
    'team:owner',
    inMigrate(io, ['node', 'src/team-owner.ts', email, ...(name ? ['--name', name] : [])], {
      input: `${password}\n`,
    }),
  )
}

/** `pnpm team:seed [--dry-run] [--no-fetch]`. Issues are fetched here, on the host, with gh. */
export async function seed(io: Io, args: string[]): Promise<void> {
  await requireTeamUp(io)
  await requireVolume(io)
  const dir = join(io.root, ISSUES_DIR)
  const file = join(dir, ISSUES_FILE)
  mkdirSync(dir, { recursive: true })
  if (!args.includes('--no-fetch')) {
    const out = await must(
      'gh issue list',
      io.run(
        'gh',
        ['issue', 'list', '--state', 'open', '--limit', String(ISSUE_LIMIT), '--json', GH_FIELDS],
        { capture: true },
      ),
    )
    let count: number
    try {
      const parsed: unknown = JSON.parse(out)
      if (!Array.isArray(parsed)) throw new Error('not a list')
      count = parsed.length
    } catch {
      throw new TeamError('gh printed something that is not a list of issues')
    }
    if (count >= ISSUE_LIMIT) io.log(`team:seed: read the first ${String(ISSUE_LIMIT)} issues only`)
    writeFileSync(`${file}.partial`, out)
    renameSync(`${file}.partial`, file)
    io.log(`team:seed: ${String(count)} open issues written to ${join(ISSUES_DIR, ISSUES_FILE)}`)
  } else if (!existsSync(file)) {
    throw new TeamError(`no ${join(ISSUES_DIR, ISSUES_FILE)}; run without --no-fetch`)
  }
  // Public issues, read in the container by its own user: readable whatever the umask.
  chmodSync(dir, 0o755)
  chmodSync(file, 0o644)
  await must(
    'team:seed',
    inMigrate(io, [
      'node',
      'src/team-seed.ts',
      ...(args.includes('--dry-run') ? ['--dry-run'] : []),
    ]),
  )
}

/** `pnpm build-hub:keys [role ...]`: new keys go into `.env.build-hub` (0600), never to the screen. */
export async function keys(io: Io, roles: string[]): Promise<void> {
  await requireTeamUp(io)
  const unknown = roles.filter((r) => !(BUILD_HUB_ROLES as readonly string[]).includes(r))
  if (unknown.length > 0) {
    throw new TeamError(
      `unknown role ${unknown.join(', ')}; roles are ${BUILD_HUB_ROLES.join(', ')}`,
    )
  }
  await requireVolume(io)
  const out = await must(
    'build-hub:keys',
    inMigrate(io, ['node', 'src/team-keys.ts', ...roles], { capture: true }),
  )
  // The rotation has committed: from here on, a failure leaves every rotated key dead.
  const lost = (why: string) =>
    new TeamError(
      `the keys were rotated, but ${why}; the old keys no longer work and the new ones are ` +
        `lost. Run ${['pnpm build-hub:keys', ...roles].join(' ')} again.`,
    )
  let secrets: Record<string, string>
  try {
    secrets = JSON.parse(out) as Record<string, string>
  } catch {
    throw lost('the key command printed no keys')
  }
  for (const [role, secret] of Object.entries(secrets)) {
    if (!(BUILD_HUB_ROLES as readonly string[]).includes(role) || !AGENT_SECRET.test(secret)) {
      throw lost('the key command printed something that is not a role key')
    }
  }
  const file = join(io.root, BUILD_HUB_ENV_FILE)
  try {
    const existing = existsSync(file) ? readFileSync(file, 'utf8') : ''
    writeFileSync(`${file}.partial`, mergeKeys(existing, secrets), { mode: 0o600 })
    chmodSync(`${file}.partial`, 0o600)
    renameSync(`${file}.partial`, file)
  } catch (error) {
    rmSync(`${file}.partial`, { force: true })
    throw lost(`${BUILD_HUB_ENV_FILE} could not be written (${(error as Error).message})`)
  }
  io.log(
    `build-hub:keys: ${Object.keys(secrets).join(', ')} written to ${BUILD_HUB_ENV_FILE}; ` +
      'their old keys no longer work',
  )
}

// ----------------------------------------------------------------------------------------
// The real Io

function systemIo(root: string): Io & { close(): void } {
  let rl: Interface | undefined
  let lines: AsyncIterator<string> | undefined
  const muted = { on: false }
  return {
    root,
    interactive: process.stdin.isTTY,
    log: (line) => {
      console.log(line)
    },
    now: () => new Date(),
    run(command, args, options = {}) {
      return new Promise((done, fail) => {
        const piped = options.input !== undefined || options.stdinFile !== undefined
        const collect = options.capture === true || options.stdoutFile !== undefined
        const child = spawn(command, args, {
          cwd: root,
          stdio: [piped ? 'pipe' : 'ignore', collect ? 'pipe' : 'inherit', 'inherit'],
        })
        let stdout = ''
        let written: Promise<void> = Promise.resolve()
        if (options.stdoutFile !== undefined && child.stdout) {
          const out = createWriteStream(options.stdoutFile, { mode: 0o600 })
          child.stdout.pipe(out)
          written = new Promise((ok, ko) => {
            out.once('finish', ok)
            out.once('error', ko)
          })
        } else if (child.stdout) {
          child.stdout.setEncoding('utf8')
          child.stdout.on('data', (chunk: string) => (stdout += chunk))
        }
        if (child.stdin) {
          if (options.stdinFile !== undefined) createReadStream(options.stdinFile).pipe(child.stdin)
          else child.stdin.end(options.input)
        }
        child.once('error', fail)
        child.once('close', (code) => {
          written.then(() => {
            done({ code: code ?? 1, stdout })
          }, fail)
        })
      })
    },
    async prompt(question, hidden = false) {
      if (!rl) {
        const output = new Writable({
          write(chunk, encoding, callback) {
            if (!muted.on) process.stdout.write(chunk as Buffer, encoding)
            callback()
          },
        })
        rl = createInterface({ input: process.stdin, output, terminal: process.stdin.isTTY })
        lines = rl[Symbol.asyncIterator]()
      }
      process.stdout.write(question)
      muted.on = hidden
      const next = await lines?.next()
      muted.on = false
      if (hidden && process.stdin.isTTY) process.stdout.write('\n')
      if (!next || next.done === true) throw new StdinClosed('no answer; stdin was closed')
      return next.value
    },
    close() {
      rl?.close()
    },
  }
}

async function main(): Promise<void> {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const [command, ...args] = process.argv.slice(2).filter((a) => a !== '--')
  const io = systemIo(root)
  try {
    await assertMainCheckout(io)
    switch (command) {
      case 'up':
        await up(io)
        break
      case 'backup':
        await backup(io)
        break
      case 'restore':
        await restore(io, args[0])
        break
      case 'owner':
        await owner(io, args)
        break
      case 'seed':
        await seed(io, args)
        break
      case 'keys':
        await keys(io, args)
        break
      default:
        throw new TeamError(
          'usage: node scripts/team.ts up | backup | restore | owner | seed | keys',
        )
    }
  } catch (error) {
    if (!(error instanceof TeamError)) throw error
    console.error(`team ${command ?? ''}: ${error.message}`)
    process.exitCode = 1
  } finally {
    io.close()
  }
}

if (isMain(import.meta)) await main()
