import { spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import pg from 'pg'
import { TEAM_DATABASE } from './guard.ts'

// `pg_dump` and `pg_restore` for the team stack (D89). They run in the team `migrate` container,
// whose image (the Dockerfile's `team` target) adds the Postgres client of the server's major
// version. The dump travels on stdout and the restore reads stdin, so nothing on the host is
// mounted writable. The password goes in PGPASSWORD, never on the command line.

/** libpq's environment for `url`, without the database (the caller names it). */
export function pgEnv(url: string): NodeJS.ProcessEnv {
  const u = new URL(url)
  return {
    PGHOST: u.hostname,
    PGPORT: u.port || '5432',
    PGUSER: decodeURIComponent(u.username),
    PGPASSWORD: decodeURIComponent(u.password),
  }
}

function run(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  stdio: 'inherit' | 'ignore' = 'inherit',
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: { ...process.env, ...env },
      stdio: ['ignore', stdio, 'inherit'],
    })
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      if (code === 0) resolve()
      else reject(new Error(`${command} failed (${signal ?? `exit ${String(code)}`})`))
    })
  })
}

/** The whole team database, custom format (`pg_dump -Fc`), to stdout. */
export function dumpToStdout(url: string): Promise<void> {
  return run('pg_dump', ['--format=custom', `--dbname=${TEAM_DATABASE}`], pgEnv(url))
}

/**
 * Replaces the team database with the dump on stdin. The dump is read to a temporary file and
 * checked with `pg_restore --list` before anything is dropped. Then the database is dropped and
 * made again, so nothing of the old schema is left, and the dump is restored in one transaction.
 * The caller stops the app first and has taken a fresh backup (`team:restore`).
 */
export async function restoreFromStdin(url: string): Promise<void> {
  const env = pgEnv(url)
  const dir = await mkdtemp(join(tmpdir(), 'team-restore-'))
  const file = join(dir, 'team.dump')
  try {
    await pipeline(process.stdin, createWriteStream(file, { mode: 0o600 }))
    await run('pg_restore', ['--list', file], env, 'ignore')

    const admin = new URL(url)
    admin.pathname = '/postgres'
    const client = new pg.Client({ connectionString: admin.toString() })
    await client.connect()
    try {
      // Fixed names, not input. FORCE ends the sessions still open on it.
      await client.query(`DROP DATABASE IF EXISTS ${TEAM_DATABASE} WITH (FORCE)`)
      await client.query(`CREATE DATABASE ${TEAM_DATABASE}`)
    } finally {
      await client.end()
    }
    await run(
      'pg_restore',
      ['--exit-on-error', '--single-transaction', `--dbname=${TEAM_DATABASE}`, file],
      env,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
