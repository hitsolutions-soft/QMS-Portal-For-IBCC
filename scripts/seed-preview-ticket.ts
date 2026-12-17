import crypto from 'node:crypto';
import { execSync } from 'node:child_process';
import { writeFileSync, unlinkSync } from 'node:fs';
import { assertRemoteTestingAllowed } from './lib/remoteTestGuard.ts';

assertRemoteTestingAllowed('seed-preview-ticket', { writes: true });

const token = 'TEST-LIVE-VERIFY-TOKEN';
const hash = crypto.createHash('sha256').update(token).digest('hex');

const sql = `
  INSERT INTO public.branch_current_tickets (
    branch_id, ticket_id, ticket_number, department_id,
    status, qr_token_hash, qr_token_created_at, issued_at, updated_at
  )
  SELECT 
    '4a917d54-a1f8-49b9-b770-afc0bf8736b0'::uuid,
    gen_random_uuid(),
    'T-LHR-PREVIEW-01',
    department_id,
    'waiting',
    '${hash}',
    now(),
    now(),
    now()
  FROM public.branch_departments
  WHERE branch_id = '4a917d54-a1f8-49b9-b770-afc0bf8736b0'::uuid
  LIMIT 1
  RETURNING ticket_number, status;
`;

writeFileSync('temp_seed.sql', sql, 'utf8');
try {
  const out = execSync('npx supabase db query --remote --yes -f temp_seed.sql', { encoding: 'utf8' });
  console.log('Seeded ticket successfully:', out);
} finally {
  try { unlinkSync('temp_seed.sql'); } catch {}
}
