/**
 * Guard for scripts that execute SQL against the LINKED (hosted) Supabase
 * project via `supabase db query --remote`. The linked project is production,
 * so these scripts refuse to run unless the operator opts in explicitly for
 * that exact project ref:
 *
 *   QMS_REMOTE_TEST_TARGET=<project-ref>   required for any remote execution
 *   QMS_REMOTE_TEST_ALLOW_WRITES=1         additionally required for scripts
 *                                          that create/modify remote data
 *
 * Read-only scripts that use `--read-only` transactions do not need this guard.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export function linkedProjectRef(): string | null {
  const file = join(resolve(import.meta.dirname, '..', '..'), 'supabase', '.temp', 'project-ref');
  return existsSync(file) ? readFileSync(file, 'utf8').trim() || null : null;
}

export function assertRemoteTestingAllowed(scriptName: string, { writes }: { writes: boolean }): void {
  const ref = linkedProjectRef();
  const target = (process.env.QMS_REMOTE_TEST_TARGET ?? '').trim();
  const allowWrites = process.env.QMS_REMOTE_TEST_ALLOW_WRITES === '1';
  const refuse = (why: string): never => {
    console.error(
      `\n[remote-test-guard] ${scriptName} REFUSED: ${why}\n` +
        `  This script runs SQL on the linked Supabase project${ref ? ` (${ref})` : ''}, which is production.\n` +
        `  To run it deliberately: QMS_REMOTE_TEST_TARGET=${ref ?? '<project-ref>'}` +
        (writes ? ' QMS_REMOTE_TEST_ALLOW_WRITES=1' : '') +
        '\n  Prefer the local PostgreSQL suites (npm test) for release gates.\n',
    );
    process.exit(2);
  };
  if (!target) refuse('QMS_REMOTE_TEST_TARGET is not set.');
  if (!ref || target !== ref) refuse(`QMS_REMOTE_TEST_TARGET does not match the linked project ref.`);
  if (writes && !allowWrites) refuse('this script writes remote data and QMS_REMOTE_TEST_ALLOW_WRITES=1 is not set.');
}
