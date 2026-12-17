/**
 * Shared isolated local Supabase/PostgreSQL harness for Portal security tests.
 *
 * Spins up an ephemeral PostgreSQL 15+ cluster in os.tmpdir() on a random
 * loopback port, installs minimal Supabase shims (roles, auth schema,
 * auth.jwt()/uid()/role()), and replays the real repository migration chain.
 *
 * Strictly local: no remote Supabase calls, no network beyond 127.0.0.1,
 * and the data directory is deleted on stop().
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
export const MIGRATIONS_DIR = join(REPO_ROOT, 'supabase', 'migrations');

/** Migrations that only make sense against the hosted project (time-boxed env exceptions). */
export const ENV_SPECIFIC_MIGRATIONS = new Set([
  '20261209000100_temp_super_admin_72h_mfa_exception.sql',
]);

const CANDIDATE_PG_BINS = [
  process.env.PG_BIN_DIR,
  'C:\\Program Files\\PostgreSQL\\15\\bin',
  'C:\\Program Files\\PostgreSQL\\16\\bin',
  'C:\\Program Files\\PostgreSQL\\17\\bin',
  resolve(REPO_ROOT, '..', 'HITZQMS_Universal Version', 'installer', 'postgresql', 'pgsql', 'bin'),
  '/usr/lib/postgresql/15/bin',
  '/usr/lib/postgresql/16/bin',
  '/usr/lib/postgresql/17/bin',
].filter((dir): dir is string => Boolean(dir));

export function resolvePgBinDir(): string {
  const exe = process.platform === 'win32' ? 'initdb.exe' : 'initdb';
  for (const dir of CANDIDATE_PG_BINS) {
    if (existsSync(join(dir, exe))) return dir;
  }
  throw new Error(
    `Local PostgreSQL binaries (${exe}) not found. Set PG_BIN_DIR or install PostgreSQL locally.`,
  );
}

export function getFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Failed to obtain free TCP port')));
        return;
      }
      const { port } = addr;
      server.close((err) => (err ? reject(err) : resolvePort(port)));
    });
  });
}

export function sqlLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

function errorText(err: unknown): string {
  if (err && typeof err === 'object' && 'stderr' in err) {
    const stderr = String((err as { stderr?: unknown }).stderr ?? '');
    if (stderr.trim()) return stderr;
  }
  return err instanceof Error ? err.message : String(err);
}

export class EphemeralLocalPostgres {
  readonly binDir: string;
  readonly dataDir: string;
  readonly logFile: string;
  readonly port: number;
  private started = false;
  private static readonly EXEC_TIMEOUT_MS = 60_000;

  private constructor(binDir: string, dataDir: string, port: number) {
    this.binDir = binDir;
    this.dataDir = dataDir;
    this.logFile = join(dataDir, 'postgres.log');
    this.port = port;
  }

  static async create(prefix: string): Promise<EphemeralLocalPostgres> {
    const binDir = resolvePgBinDir();
    const dataDir = mkdtempSync(join(tmpdir(), prefix));
    const port = await getFreePort();
    return new EphemeralLocalPostgres(binDir, dataDir, port);
  }

  private bin(name: string): string {
    return join(this.binDir, process.platform === 'win32' ? `${name}.exe` : name);
  }

  start() {
    execFileSync(
      this.bin('initdb'),
      ['-D', this.dataDir, '-U', 'postgres', '-A', 'trust', '--encoding=UTF8', '--no-locale'],
      { stdio: ['ignore', 'pipe', 'pipe'], timeout: EphemeralLocalPostgres.EXEC_TIMEOUT_MS },
    );
    try {
      execFileSync(
        this.bin('pg_ctl'),
        ['-D', this.dataDir, '-l', this.logFile, '-o', `-h 127.0.0.1 -p ${this.port} -k ""`, '-w', 'start'],
        { stdio: 'ignore', timeout: EphemeralLocalPostgres.EXEC_TIMEOUT_MS },
      );
      this.started = true;
    } catch (err) {
      const logTail = existsSync(this.logFile)
        ? readFileSync(this.logFile, 'utf8').slice(-2000)
        : '(no postgres.log)';
      throw new Error(`pg_ctl start failed: ${errorText(err)}\npostgres.log:\n${logTail}`);
    }
  }

  stop() {
    if (this.started || existsSync(join(this.dataDir, 'postmaster.pid'))) {
      try {
        execFileSync(this.bin('pg_ctl'), ['-D', this.dataDir, '-m', 'fast', '-w', 'stop'], {
          stdio: 'ignore',
          timeout: EphemeralLocalPostgres.EXEC_TIMEOUT_MS,
        });
      } catch {
        // Best-effort cleanup
      }
      this.started = false;
    }
    try {
      rmSync(this.dataDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
  }

  private psql(args: string[]): string {
    return execFileSync(
      this.bin('psql'),
      ['-h', '127.0.0.1', '-p', String(this.port), '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', ...args],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: EphemeralLocalPostgres.EXEC_TIMEOUT_MS },
    );
  }

  private withTempSql<T>(sql: string, fn: (path: string) => T): T {
    const tmpSql = join(this.dataDir, `s_${Date.now()}_${Math.random().toString(36).slice(2)}.sql`);
    writeFileSync(tmpSql, sql, 'utf8');
    try {
      return fn(tmpSql);
    } finally {
      try {
        rmSync(tmpSql, { force: true });
      } catch {
        // Best-effort cleanup
      }
    }
  }

  execFile(sqlPath: string) {
    this.psql(['-q', '-f', sqlPath]);
  }

  execSql(sql: string) {
    this.withTempSql(sql, (p) => this.execFile(p));
  }

  /** Runs SQL whose final output line is a JSON document and parses it. */
  queryJson<T>(sql: string): T {
    const stdout = this.withTempSql(sql, (p) => this.psql(['-t', '-A', '-f', p]));
    const lines = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && (line.startsWith('{') || line.startsWith('[') || line === 'null'));
    const jsonLine = lines.at(-1);
    if (!jsonLine) {
      throw new Error(`Expected JSON output from psql, got: ${stdout}`);
    }
    return JSON.parse(jsonLine) as T;
  }

  queryJsonWithPgError<T>(sql: string): { data: T | null; error: { message: string; code?: string } | null } {
    try {
      return { data: this.queryJson<T>(sql), error: null };
    } catch (err: unknown) {
      const text = errorText(err);
      const codeMatch = /SQLSTATE\s+([0-9A-Z]{5})/i.exec(text);
      return { data: null, error: { message: text.trim(), code: codeMatch?.[1] } };
    }
  }

  /** Returns the error text when the SQL fails, or null when it succeeds. */
  tryExec(sql: string): string | null {
    try {
      this.execSql(sql);
      return null;
    } catch (err: unknown) {
      return errorText(err);
    }
  }
}

/** Minimal Supabase platform shims matching the hosted roles and auth helpers. */
export function bootstrapSupabaseShims(pg: EphemeralLocalPostgres) {
  pg.execSql(`
    create role anon nologin;
    create role authenticated nologin;
    create role service_role nologin bypassrls;
    create role supabase_read_only_user nologin;

    create schema if not exists auth;
    create schema if not exists extensions;
    create extension if not exists pgcrypto with schema extensions;
    create publication supabase_realtime;

    grant usage on schema public to anon, authenticated, service_role, supabase_read_only_user;
    grant usage on schema auth to authenticated, service_role;

    create table auth.users (
      id uuid primary key,
      email text,
      email_confirmed_at timestamptz default now(),
      deleted_at timestamptz,
      banned_until timestamptz,
      created_at timestamptz default now(),
      raw_user_meta_data jsonb default '{}'::jsonb
    );

    create or replace function auth.jwt()
    returns jsonb language sql stable
    as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb; $$;

    create or replace function auth.uid()
    returns uuid language sql stable
    as $$ select nullif(auth.jwt() ->> 'sub', '')::uuid; $$;

    create or replace function auth.role()
    returns text language sql stable
    as $$ select coalesce(auth.jwt() ->> 'role', ''); $$;
  `);
}

/** Replays every repository migration in order (skipping hosted-only env exceptions). */
export function replayMigrationChain(pg: EphemeralLocalPostgres): string[] {
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  const applied: string[] = [];
  for (const file of files) {
    if (ENV_SPECIFIC_MIGRATIONS.has(file)) continue;
    if (file === '20261121000100_phase04_live_monitoring_and_realtime.sql') {
      // Phase 04 seeds data for a pre-existing branch; mirror the hosted precondition.
      pg.execSql(`
        insert into public.branches (id, code, name, status, timezone)
        values ('4a917d54-a1f8-49b9-b770-afc0bf8736b0', 'LHR_SEED', 'Bootstrap Seed Branch', 'active', 'Asia/Karachi')
        on conflict (id) do nothing;
      `);
    }
    try {
      pg.execFile(join(MIGRATIONS_DIR, file));
    } catch (err) {
      throw new Error(`Migration ${file} failed locally:\n${errorText(err)}`);
    }
    applied.push(file);
  }
  return applied;
}

export interface ClaimOptions {
  aal?: string | null;
  roleClaim?: string;
  iss?: string;
}

/** Wraps SQL in a rolled-back transaction executed as `authenticated` with the given JWT claims. */
export function asAuthenticated(userId: string, sql: string, opts: ClaimOptions = {}): string {
  const claims: Record<string, unknown> = { sub: userId, role: opts.roleClaim ?? 'authenticated' };
  if (opts.aal !== null) claims.aal = opts.aal ?? 'aal1';
  if (opts.iss) claims.iss = opts.iss;
  return `
    begin;
    set local role authenticated;
    select set_config('request.jwt.claims', ${sqlLiteral(JSON.stringify(claims))}, true);
    ${sql}
    rollback;
  `;
}

/** Wraps SQL in a rolled-back transaction executed as `anon`. */
export function asAnon(sql: string): string {
  return `
    begin;
    set local role anon;
    select set_config('request.jwt.claims', '{"role":"anon"}', true);
    ${sql}
    rollback;
  `;
}

export interface TestResult {
  suite: string;
  name: string;
  passed: boolean;
  error?: string;
}

export function createRecorder() {
  const results: TestResult[] = [];
  const record = (suite: string, name: string, passed: boolean, error?: string) => {
    results.push({ suite, name, passed, error });
    console.log(`  ${passed ? '✓ PASS' : '✗ FAIL'}: ${name}`);
    if (!passed && error) console.error(`     ${error}`);
  };
  const check = async (suite: string, name: string, fn: () => unknown | Promise<unknown>) => {
    try {
      await fn();
      record(suite, name, true);
    } catch (err) {
      record(suite, name, false, err instanceof Error ? err.message : String(err));
    }
  };
  return { results, record, check };
}
