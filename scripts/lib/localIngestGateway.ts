/**
 * Local-only adapter that lets the real `branch-sync-ingest` edge handler run
 * against an ephemeral PostgreSQL (see `localSupabase.ts`) through the same
 * service_role RPCs the hosted gateway uses. Never contacts a hosted project.
 */

import { type EphemeralLocalPostgres, sqlLiteral } from './localSupabase.ts';
import type { IngestDbClient } from '../../supabase/functions/branch-sync-ingest/handler.ts';

export function serviceRoleRpc(pg: EphemeralLocalPostgres, callSql: string) {
  return pg.queryJsonWithPgError<Record<string, unknown>>(`
    begin;
    set local role service_role;
    select set_config('request.jwt.claims', '{"role":"service_role"}', true);
    do $$
    declare v_res jsonb;
    begin
      v_res := ${callSql};
      perform set_config('app.last_rpc_result', v_res::text, true);
    exception when others then
      raise exception 'SQLSTATE %: %', SQLSTATE, SQLERRM;
    end;
    $$;
    select current_setting('app.last_rpc_result');
    commit;
  `);
}

export function makeLocalIngestDbClient(pg: EphemeralLocalPostgres): IngestDbClient {
  return {
    async findInstallationByKeyHash(hash: string) {
      return pg.queryJsonWithPgError(`
        select coalesce((
          select row_to_json(t)::jsonb from (
            select id, branch_id, installation_code, display_name, status, revoked_at, sync_protocol_version
            from public.branch_installations where api_key_hash = ${sqlLiteral(hash)}
          ) t
        ), 'null'::jsonb)::text;
      `) as never;
    },
    async rpc(fn: string, args: Record<string, unknown>) {
      const inst = sqlLiteral(String(args.p_installation_id));
      const ip = args.p_client_ip ? sqlLiteral(String(args.p_client_ip)) : 'NULL';
      const proto = String(Number(args.p_protocol_version ?? 1));
      if (fn === 'record_branch_heartbeat') {
        // Mirrors PostgREST: the optional p_ui_activity is passed only when present.
        const ui = 'p_ui_activity' in args
          ? `, p_ui_activity => ${sqlLiteral(JSON.stringify(args.p_ui_activity))}::jsonb`
          : '';
        return serviceRoleRpc(
          pg,
          `public.record_branch_heartbeat(p_installation_id => ${inst}::uuid, p_client_ip => ${ip}, p_protocol_version => ${proto}${ui})`,
        );
      }
      if (fn === 'ingest_branch_event_batch') {
        return serviceRoleRpc(
          pg,
          `public.ingest_branch_event_batch(${inst}::uuid, ${sqlLiteral(JSON.stringify(args.p_events ?? []))}::jsonb, ${ip}, ${proto})`,
        );
      }
      throw new Error(`Unexpected RPC ${fn}`);
    },
  } as IngestDbClient;
}
