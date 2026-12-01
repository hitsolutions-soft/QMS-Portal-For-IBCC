import { createClient } from 'npm:@supabase/supabase-js@2';

const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';

const jsonHeaders = {
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};

const PROHIBITED_PII_KEYS = new Set([
  'patient_name',
  'name',
  'patient_phone',
  'phone',
  'cnic',
  'national_id',
  'email',
  'password',
  'encrypted_password',
  'device_token',
  'device_login_token',
  'view_token',
  'session_token',
  'secret',
]);

function reply(status: number, payload: Record<string, unknown>) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      ...jsonHeaders,
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'authorization, x-branch-key, content-type',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
    },
  });
}

async function computeSha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const hashBuffer = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function hasProhibitedKeys(obj: unknown, foundKeys: string[] = []): boolean {
  if (!obj || typeof obj !== 'object') return false;
  if (Array.isArray(obj)) {
    for (const item of obj) {
      if (hasProhibitedKeys(item, foundKeys)) return true;
    }
    return false;
  }
  for (const [key, val] of Object.entries(obj as Record<string, unknown>)) {
    const normalizedKey = key.trim().toLowerCase();
    if (PROHIBITED_PII_KEYS.has(normalizedKey)) {
      foundKeys.push(key);
      return true;
    }
    if (val && typeof val === 'object') {
      if (hasProhibitedKeys(val, foundKeys)) return true;
    }
  }
  return false;
}

Deno.serve(async (request: Request) => {
  // CORS Preflight
  if (request.method === 'OPTIONS') {
    return new Response('ok', {
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'authorization, x-branch-key, content-type',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
      },
    });
  }

  if (request.method !== 'POST') {
    return reply(405, { error: 'Method not allowed. Use POST.' });
  }

  // Enforce maximum payload size (2 MB)
  const contentLength = Number(request.headers.get('content-length') ?? '0');
  if (Number.isFinite(contentLength) && contentLength > 2_097_152) {
    return reply(413, { error: 'Payload exceeds maximum limit of 2 MB.' });
  }

  if (!supabaseUrl || !serviceRoleKey) {
    return reply(500, { error: 'Server configuration error.' });
  }

  // 1. Authenticate Branch Installation via x-branch-key
  const rawKeyHeader = request.headers.get('x-branch-key') ??
    request.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? '';
  const branchKey = rawKeyHeader.trim();

  if (!branchKey || branchKey.length < 32) {
    return reply(401, {
      error: 'Installation authentication required. Provide a valid x-branch-key header.',
    });
  }

  const keyHash = await computeSha256Hex(branchKey);

  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  // Query installation by key hash
  const { data: installation, error: instError } = await supabase
    .from('branch_installations')
    .select('id, branch_id, installation_code, display_name, status')
    .eq('api_key_hash', keyHash)
    .single();

  if (instError || !installation) {
    return reply(401, { error: 'Invalid branch installation credentials.' });
  }

  if (installation.status === 'suspended') {
    return reply(403, { error: 'Branch installation is currently suspended.' });
  }

  if (installation.status === 'revoked') {
    return reply(403, { error: 'Branch installation has been revoked.' });
  }

  if (installation.status !== 'active') {
    return reply(403, { error: `Branch installation is not active (status: ${installation.status}).` });
  }

  // 2. Parse & Validate Ingestion Batch
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return reply(400, { error: 'Malformed JSON payload.' });
  }

  const events: unknown[] = Array.isArray(body)
    ? body
    : (body && typeof body === 'object' && Array.isArray((body as Record<string, unknown>).events))
    ? ((body as Record<string, unknown>).events as unknown[])
    : [];

  // Enforce maximum batch size limit (100 events per ingestion batch)
  if (events.length > 100) {
    return reply(400, { error: 'Batch exceeds maximum limit of 100 events.' });
  }

  const clientIp = request.headers.get('cf-connecting-ip') ??
    request.headers.get('x-forwarded-for')?.split(',')[0].trim() ??
    request.headers.get('x-real-ip') ?? null;

  // Handle Heartbeat / Empty Batch
  if (events.length === 0) {
    await supabase
      .from('branch_installations')
      .update({
        last_heartbeat_at: new Date().toISOString(),
        last_ip_address: clientIp,
        updated_at: new Date().toISOString(),
      })
      .eq('id', installation.id);

    return reply(200, {
      success: true,
      installation_id: installation.id,
      branch_id: installation.branch_id,
      accepted_count: 0,
      duplicate_count: 0,
      accepted_ids: [],
      server_time: new Date().toISOString(),
    });
  }

  // 3. Validate Each Event in Batch
  for (let i = 0; i < events.length; i++) {
    const ev = events[i] as Record<string, unknown>;

    if (!ev || typeof ev !== 'object') {
      return reply(400, { error: `Event at index ${i} is not a valid object.` });
    }

    // Required fields check
    const eventId = ev.event_id;
    const eventBranchId = ev.branch_id;
    const aggregateType = ev.aggregate_type;
    const aggregateId = ev.aggregate_id;
    const eventType = ev.event_type;
    const occurredAt = ev.occurred_at;

    if (!eventId || !eventBranchId || !aggregateType || !aggregateId || !eventType || !occurredAt) {
      return reply(400, {
        error: `Event at index ${i} is missing required fields (event_id, branch_id, aggregate_type, aggregate_id, event_type, occurred_at).`,
      });
    }

    // Strict Cross-Branch Spoofing Prevention
    if (eventBranchId !== installation.branch_id) {
      return reply(403, {
        error: `Cross-branch spoofing rejected: Installation ${installation.installation_code} belongs to branch ${installation.branch_id}, but event declared branch ${eventBranchId}.`,
      });
    }

    // Defense-in-depth PII / Secret quarantine scan
    const foundPii: string[] = [];
    if (hasProhibitedKeys(ev.payload, foundPii) || hasProhibitedKeys(ev.metadata, foundPii)) {
      return reply(422, {
        error: `Event ${eventId} contains prohibited PII or sensitive secret field: '${foundPii[0]}'. Submission quarantined and rejected.`,
      });
    }
  }

  // 4. Ingest Event Batch via Database RPC
  const { data: ingestResult, error: rpcError } = await supabase.rpc('ingest_branch_event_batch', {
    p_installation_id: installation.id,
    p_events: events,
    p_client_ip: clientIp,
  });

  if (rpcError) {
    return reply(500, {
      error: `Database ingestion failed: ${rpcError.message}`,
    });
  }

  return reply(200, ingestResult);
});
