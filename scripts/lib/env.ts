import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

function readEnvLocalValue(key: string): string | undefined {
  const envPath = resolve(process.cwd(), '.env.local');
  if (!existsSync(envPath)) return undefined;
  const content = readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const k = line.slice(0, eqIndex).trim();
    if (k === key) {
      return line.slice(eqIndex + 1).trim().replace(/^["']|["']$/g, '');
    }
  }
  return undefined;
}

export function getSupabaseUrl(): string {
  const raw =
    process.env.SUPABASE_URL?.trim() ||
    process.env.VITE_SUPABASE_URL?.trim() ||
    readEnvLocalValue('VITE_SUPABASE_URL') ||
    '';
  const cleaned = raw.replace(/\/+$/, '');
  if (!cleaned || cleaned.includes('YOUR_PROJECT_REF')) {
    throw new Error(
      'Missing Supabase URL. Set SUPABASE_URL or VITE_SUPABASE_URL in the environment or .env.local.'
    );
  }
  return cleaned;
}

export function getSupabaseAuthIssuer(): string {
  return `${getSupabaseUrl()}/auth/v1`;
}

export function getSupabaseFunctionUrl(functionName: string): string {
  return `${getSupabaseUrl()}/functions/v1/${functionName}`;
}

export function getPreviewUrl(): string {
  const raw = (process.env.PREVIEW_URL || process.argv[2] || '').trim().replace(/\/+$/, '');
  if (!raw) {
    throw new Error(
      'Missing preview URL. Pass PREVIEW_URL=<https://your-preview.vercel.app> or provide it as the first CLI argument.'
    );
  }
  return raw;
}
