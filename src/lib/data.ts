import { supabase } from './supabase';
import { deriveDispenserState, type DispenserTelemetryRow } from './dispenserState';
import type {
  AuditLog,
  Branch,
  BranchMembership,
  BranchRole,
  GlobalRole,
  PortalAccess,
  PortalUser,
  ExecutiveMetrics,
  BranchMonitoringCard,
  DepartmentMonitoring,
  CounterMonitoring,
  TicketCentralRecord,
  TicketAuditEvent,
  CounterHistoryEvent,
  BranchInstallation,
  AnalyticsExecutivePayload,
  BranchComparisonRecord,
  DepartmentWorkloadRecord,
  CounterUtilizationRecord,
  TicketLifecycleRecord,
  SequenceResetRecord,
  SyncHealthRecord,
  FeedbackSummaryPayload,
  FeedbackRecord,
  PublicQueueTrackingData,
  QrRevokeResult,
  BranchActivationCode,
} from './types';

export async function loadPortalAccess(userId: string): Promise<PortalAccess> {
  if (!supabase) throw new Error('Supabase is not configured.');

  const [branchResult, roleResult, membershipResult] = await Promise.all([
    supabase
      .from('branches')
      .select('id, code, name, status, timezone, qr_tracking_enabled, created_at, updated_at')
      .neq('status', 'inactive')
      .order('name'),
    supabase.from('global_user_roles').select('role').eq('user_id', userId),
    supabase
      .from('branch_memberships')
      .select('branch_id, role, is_active')
      .eq('user_id', userId)
      .eq('is_active', true),
  ]);

  if (branchResult.error) throw branchResult.error;
  if (roleResult.error) throw roleResult.error;
  if (membershipResult.error) throw membershipResult.error;

  return {
    branches: (branchResult.data ?? []) as Branch[],
    globalRoles: (roleResult.data ?? []).map((row) => row.role as GlobalRole),
    memberships: (membershipResult.data ?? []) as BranchMembership[],
  };
}

export async function loadRecentAuditLogs(options?: {
  limit?: number;
  branchId?: string;
  outcome?: string;
  resourceType?: string;
}): Promise<AuditLog[]> {
  if (!supabase) throw new Error('Supabase is not configured.');

  let query = supabase
    .from('audit_logs')
    .select('id, branch_id, actor_user_id, actor_type, action, resource_type, resource_id, outcome, metadata, created_at')
    .order('created_at', { ascending: false })
    .limit(options?.limit ?? 50);

  if (options?.branchId) {
    query = query.eq('branch_id', options.branchId);
  }
  if (options?.outcome && options.outcome !== 'all') {
    query = query.eq('outcome', options.outcome);
  }
  if (options?.resourceType && options.resourceType !== 'all') {
    query = query.eq('resource_type', options.resourceType);
  }

  const { data, error } = await query;
  if (error) throw error;
  return (data ?? []) as AuditLog[];
}

export async function loadPortalUsers(): Promise<PortalUser[]> {
  if (!supabase) throw new Error('Supabase is not configured.');

  // Try the secure RPC first
  const { data: rpcData, error: rpcError } = await supabase.rpc('admin_get_portal_users');
  if (!rpcError && rpcData) {
    return (rpcData as any[]).map((row) => ({
      id: row.id,
      email: row.email || 'Internal Account',
      display_name: row.display_name || 'Portal User',
      is_active: row.is_active ?? true,
      created_at: row.created_at,
      updated_at: row.updated_at,
      global_roles: (row.global_roles ?? []) as GlobalRole[],
      branch_memberships: (row.branch_memberships ?? []) as any[],
    }));
  }

  // Fallback to table queries allowed by RLS
  const [profilesRes, rolesRes, membershipsRes, branchesRes] = await Promise.all([
    supabase.from('profiles').select('id, display_name, is_active, created_at, updated_at').order('created_at', { ascending: false }),
    supabase.from('global_user_roles').select('user_id, role'),
    supabase.from('branch_memberships').select('user_id, branch_id, role, is_active'),
    supabase.from('branches').select('id, code, name'),
  ]);

  if (profilesRes.error) throw profilesRes.error;

  const branchMap = new Map((branchesRes.data ?? []).map((b) => [b.id, b]));

  return (profilesRes.data ?? []).map((p) => {
    const userRoles = (rolesRes.data ?? [])
      .filter((r) => r.user_id === p.id)
      .map((r) => r.role as GlobalRole);

    const userMemberships = (membershipsRes.data ?? [])
      .filter((m) => m.user_id === p.id)
      .map((m) => {
        const br = branchMap.get(m.branch_id);
        return {
          branch_id: m.branch_id,
          branch_name: br?.name ?? 'Branch',
          branch_code: br?.code ?? '—',
          role: m.role as BranchRole,
          is_active: m.is_active,
        };
      });

    return {
      id: p.id,
      email: 'Registered User',
      display_name: p.display_name || 'Portal User',
      is_active: p.is_active,
      created_at: p.created_at,
      updated_at: p.updated_at,
      global_roles: userRoles,
      branch_memberships: userMemberships,
    };
  });
}

export async function createBranch(payload: {
  code: string;
  name: string;
  status?: Branch['status'];
  timezone?: string;
}): Promise<Branch> {
  if (!supabase) throw new Error('Supabase is not configured.');

  const { data, error } = await supabase.rpc('admin_create_branch', {
    p_code: payload.code.trim().toUpperCase(),
    p_name: payload.name.trim(),
    p_status: payload.status ?? 'active',
    p_timezone: payload.timezone?.trim() || 'Asia/Karachi',
  });

  if (error) throw error;
  return data as Branch;
}

export async function updateBranch(payload: {
  id: string;
  name: string;
  status: Branch['status'];
  timezone: string;
}): Promise<Branch> {
  if (!supabase) throw new Error('Supabase is not configured.');

  const { data, error } = await supabase.rpc('admin_update_branch', {
    p_branch_id: payload.id,
    p_name: payload.name.trim(),
    p_status: payload.status,
    p_timezone: payload.timezone.trim(),
  });

  if (error) throw error;
  return data as Branch;
}

export async function toggleUserActive(userId: string, isActive: boolean): Promise<void> {
  if (!supabase) throw new Error('Supabase is not configured.');

  const { error } = await supabase.rpc('admin_toggle_user_active', {
    p_user_id: userId,
    p_is_active: isActive,
  });

  if (error) throw error;
}

export async function manageBranchMembership(
  userId: string,
  branchId: string,
  role: BranchRole,
  action: 'assign' | 'revoke'
): Promise<void> {
  if (!supabase) throw new Error('Supabase is not configured.');

  const { error } = await supabase.rpc('admin_manage_branch_membership', {
    p_user_id: userId,
    p_branch_id: branchId,
    p_role: role,
    p_action: action,
  });

  if (error) throw error;
}

export async function manageGlobalRole(
  userId: string,
  role: GlobalRole,
  action: 'grant' | 'revoke'
): Promise<void> {
  if (!supabase) throw new Error('Supabase is not configured.');

  const { error } = await supabase.rpc('admin_manage_global_role', {
    p_user_id: userId,
    p_role: role,
    p_action: action,
  });

  if (error) throw error;
}

export type NewUserAccess =
  | { type: 'global'; role: 'head_office_admin' | 'head_office_auditor' }
  | { type: 'branch'; branch_id: string; role: 'branch_manager' | 'branch_operator' };

async function invokeManageUser(body: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (!supabase) throw new Error('Supabase is not configured.');
  const { data, error } = await supabase.functions.invoke('admin-manage-user', { body });
  if (error) {
    // Surface the server's own message (e.g. "An account with this email already exists.").
    const context = (error as { context?: Response }).context;
    const payload = context && typeof context.json === 'function' ? await context.json().catch(() => null) : null;
    throw new Error(payload?.error || error.message || 'The request could not be completed.');
  }
  return (data ?? {}) as Record<string, unknown>;
}

export async function createPortalUser(payload: {
  email: string;
  display_name: string;
  password: string;
  must_change_password: boolean;
  access: NewUserAccess;
}): Promise<string> {
  const data = await invokeManageUser({ action: 'create', ...payload });
  return String(data.user_id ?? '');
}

export async function adminSetUserPassword(userId: string, password: string, mustChangePassword: boolean): Promise<void> {
  await invokeManageUser({ action: 'set_password', user_id: userId, password, must_change_password: mustChangePassword });
}

export async function deletePortalUser(userId: string): Promise<void> {
  await invokeManageUser({ action: 'delete', user_id: userId });
}

/** Self-service password change; confirms the current password first. */
export async function changeOwnPassword(email: string, currentPassword: string, newPassword: string): Promise<void> {
  if (!supabase) throw new Error('Supabase is not configured.');
  const { error: verifyError } = await supabase.auth.signInWithPassword({ email, password: currentPassword });
  if (verifyError) throw new Error('The current password is incorrect.');
  const { error } = await supabase.auth.updateUser({ password: newPassword, data: { must_change_password: false } });
  if (error) throw new Error(error.message || 'The password could not be changed.');
}

/** Sets the signed-in user's own display name (profile, System Logs, printed reports). */
export async function updateMyDisplayName(displayName: string): Promise<string> {
  if (!supabase) throw new Error('Supabase is not configured.');
  const { data, error } = await supabase.rpc('update_my_display_name', { p_display_name: displayName });
  if (error) throw new Error(error.message || 'Your name could not be saved.');
  const saved = (data as { display_name?: string } | null)?.display_name ?? displayName.trim();
  // Keep the session copy in step so the top bar and sidebar update straight away.
  await supabase.auth.updateUser({ data: { display_name: saved } });
  return saved;
}

/** The signed-in user's own name as stored in their profile. */
export async function loadMyDisplayName(userId: string): Promise<string | null> {
  if (!supabase) return null;
  const { data } = await supabase.from('profiles').select('display_name').eq('id', userId).maybeSingle();
  const name = (data as { display_name?: string } | null)?.display_name?.trim();
  return name || null;
}

// ============================================================================
// PHASE 04 — LIVE MONITORING & OPERATIONS DATA LOADERS
// ============================================================================

export async function loadExecutiveMetrics(
  branchId?: string,
  summaryDate?: string
): Promise<ExecutiveMetrics> {
  if (!supabase) throw new Error('Supabase is not configured.');

  const { data, error } = await supabase.rpc('get_executive_metrics', {
    p_branch_id: branchId || null,
    p_summary_date: summaryDate || null,
  });

  if (error) throw error;
  return (data ?? {
    total_branches: 0,
    active_branches: 0,
    connected_branches: 0,
    offline_branches: 0,
    active_tickets: 0,
    waiting_tickets: 0,
    serving_tickets: 0,
    held_tickets: 0,
    stale_unresolved_tickets: 0,
    active_counters: 0,
    offline_counters: 0,
    completed_today: 0,
    skipped_today: 0,
    issued_today: 0,
    avg_wait_seconds: 0,
  }) as ExecutiveMetrics;
}

export async function loadBranchMonitoringCards(): Promise<BranchMonitoringCard[]> {
  if (!supabase) throw new Error('Supabase is not configured.');

  const { data, error } = await supabase.rpc('get_branch_monitoring_cards');
  if (error) throw error;
  const cards = ((data ?? []) as BranchMonitoringCard[]).filter(
    (card) => card.branch_status !== 'inactive'
  );
  return attachDispenserActivity(cards);
}

async function attachDispenserActivity(cards: BranchMonitoringCard[]): Promise<BranchMonitoringCard[]> {
  const ids = cards.map((c) => c.installation_id).filter((id): id is string => Boolean(id));
  let rows: DispenserTelemetryRow[] = [];
  if (supabase && ids.length > 0) {
    const { data, error } = await supabase
      .from('branch_installation_telemetry')
      .select('installation_id, ui_activity_reported_at, dispenser_active, active_dispensers, dispenser_last_active_at')
      .in('installation_id', ids);
    if (!error && Array.isArray(data)) rows = data as DispenserTelemetryRow[];
  }
  const byId = new Map(rows.map((r) => [r.installation_id, r]));
  return cards.map((card) => {
    const row = card.installation_id ? byId.get(card.installation_id) : undefined;
    const state = deriveDispenserState(card, row);
    return {
      ...card,
      dispenser_state: state,
      active_dispensers: state === 'active' || state === 'inactive' ? (row?.active_dispensers ?? null) : null,
      dispenser_last_active_at: row?.dispenser_last_active_at ?? null,
    };
  });
}

export async function loadDepartmentMonitoring(
  branchId?: string,
  date?: string
): Promise<DepartmentMonitoring[]> {
  if (!supabase) throw new Error('Supabase is not configured.');

  const { data, error } = await supabase.rpc('get_department_monitoring', {
    p_branch_id: branchId || null,
    p_date: date || null,
  });
  if (error) throw error;
  return (data ?? []) as DepartmentMonitoring[];
}

export async function loadCounterMonitoring(
  branchId?: string
): Promise<CounterMonitoring[]> {
  if (!supabase) throw new Error('Supabase is not configured.');

  const { data, error } = await supabase.rpc('get_counter_monitoring', {
    p_branch_id: branchId || null,
  });
  if (error) throw error;
  return (data ?? []) as CounterMonitoring[];
}

export async function loadTicketCentralRegistry(options: {
  branchId?: string;
  departmentId?: string;
  status?: string;
  search?: string;
  limit?: number;
  offset?: number;
}): Promise<{ records: TicketCentralRecord[]; total: number }> {
  if (!supabase) throw new Error('Supabase is not configured.');

  const { data, error } = await supabase.rpc('get_ticket_central_registry', {
    p_branch_id: options.branchId || null,
    p_department_id: options.departmentId || null,
    p_status: options.status && options.status !== 'all' ? options.status : null,
    p_search: options.search ? options.search.trim() : null,
    p_limit: options.limit ?? 50,
    p_offset: options.offset ?? 0,
  });

  if (error) throw error;
  const rows = (data ?? []) as TicketCentralRecord[];
  const total = rows.length > 0 ? Number(rows[0].total_records) : 0;
  return { records: rows, total };
}

export async function loadTicketAuditTrail(ticketId: string): Promise<TicketAuditEvent[]> {
  if (!supabase) throw new Error('Supabase is not configured.');

  const { data, error } = await supabase.rpc('get_ticket_audit_trail', {
    p_ticket_id: ticketId,
  });
  if (error) throw error;
  return (data ?? []) as TicketAuditEvent[];
}

export async function loadCounterHistory(counterId: string): Promise<CounterHistoryEvent[]> {
  if (!supabase) throw new Error('Supabase is not configured.');

  const { data, error } = await supabase.rpc('get_counter_history', {
    p_counter_id: counterId,
  });
  if (error) throw error;
  return (data ?? []) as CounterHistoryEvent[];
}

export async function loadBranchInstallations(branchId?: string): Promise<BranchInstallation[]> {
  if (!supabase) throw new Error('Supabase is not configured.');

  const { data, error } = await supabase.rpc('admin_get_branch_installations', {
    p_branch_id: branchId || null,
  });
  if (error) throw error;
  return (data ?? []) as BranchInstallation[];
}

export async function loadRecentOperationalEvents(options?: {
  limit?: number;
  branchId?: string;
  /** Inclusive ISO lower bound on occurred_at (e.g. Karachi day start). */
  occurredFrom?: string;
  /** Exclusive ISO upper bound on occurred_at (e.g. next Karachi day start). */
  occurredBefore?: string;
}): Promise<TicketAuditEvent[]> {
  if (!supabase) throw new Error('Supabase is not configured.');

  let query = supabase
    .from('ingested_events')
    .select('event_id, event_type, occurred_at, ingested_at, actor, payload, metadata')
    .order('occurred_at', { ascending: false })
    .limit(options?.limit ?? 25);

  if (options?.branchId) {
    query = query.eq('branch_id', options.branchId);
  }
  if (options?.occurredFrom) {
    query = query.gte('occurred_at', options.occurredFrom);
  }
  if (options?.occurredBefore) {
    query = query.lt('occurred_at', options.occurredBefore);
  }

  const { data, error } = await query;
  if (error) throw error;
  return (data ?? []) as TicketAuditEvent[];
}

// ============================================================================
// Phase 05: Historical Analytics & Reporting Data Loaders
// ============================================================================

export async function loadAnalyticsExecutiveSummary(
  branchId?: string,
  startDate?: string,
  endDate?: string
): Promise<AnalyticsExecutivePayload> {
  if (!supabase) throw new Error('Supabase is not configured.');

  const { data, error } = await supabase.rpc('get_analytics_executive_summary', {
    p_branch_id: branchId || null,
    p_start_date: startDate || null,
    p_end_date: endDate || null,
  });

  if (error) throw error;
  return data as AnalyticsExecutivePayload;
}

export async function loadAnalyticsBranchComparison(
  startDate?: string,
  endDate?: string
): Promise<BranchComparisonRecord[]> {
  if (!supabase) throw new Error('Supabase is not configured.');

  const { data, error } = await supabase.rpc('get_analytics_branch_comparison', {
    p_start_date: startDate || null,
    p_end_date: endDate || null,
  });

  if (error) throw error;
  return (data ?? []) as BranchComparisonRecord[];
}

export async function loadAnalyticsDepartmentWorkload(
  branchId?: string,
  startDate?: string,
  endDate?: string
): Promise<DepartmentWorkloadRecord[]> {
  if (!supabase) throw new Error('Supabase is not configured.');

  const { data, error } = await supabase.rpc('get_analytics_department_workload', {
    p_branch_id: branchId || null,
    p_start_date: startDate || null,
    p_end_date: endDate || null,
  });

  if (error) throw error;
  return (data ?? []) as DepartmentWorkloadRecord[];
}

export async function loadAnalyticsCounterUtilization(
  branchId?: string,
  startDate?: string,
  endDate?: string
): Promise<CounterUtilizationRecord[]> {
  if (!supabase) throw new Error('Supabase is not configured.');

  const { data, error } = await supabase.rpc('get_analytics_counter_utilization', {
    p_branch_id: branchId || null,
    p_start_date: startDate || null,
    p_end_date: endDate || null,
  });

  if (error) throw error;
  return (data ?? []) as CounterUtilizationRecord[];
}

export async function loadAnalyticsTicketLifecycle(options: {
  branchId?: string;
  departmentId?: string;
  status?: string;
  startDate?: string;
  endDate?: string;
  search?: string;
  limit?: number;
  offset?: number;
}): Promise<TicketLifecycleRecord[]> {
  if (!supabase) throw new Error('Supabase is not configured.');

  const { data, error } = await supabase.rpc('get_analytics_ticket_lifecycle', {
    p_branch_id: options.branchId || null,
    p_department_id: options.departmentId || null,
    p_status: options.status || null,
    p_start_date: options.startDate || null,
    p_end_date: options.endDate || null,
    p_search: options.search ? options.search.trim() : null,
    p_limit: options.limit ?? 50,
    p_offset: options.offset ?? 0,
  });

  if (error) throw error;
  return (data ?? []) as TicketLifecycleRecord[];
}

export async function loadAnalyticsSequenceResetActivity(options: {
  branchId?: string;
  startDate?: string;
  endDate?: string;
  limit?: number;
  offset?: number;
}): Promise<SequenceResetRecord[]> {
  if (!supabase) throw new Error('Supabase is not configured.');

  const { data, error } = await supabase.rpc('get_analytics_sequence_reset_activity', {
    p_branch_id: options.branchId || null,
    p_start_date: options.startDate || null,
    p_end_date: options.endDate || null,
    p_limit: options.limit ?? 50,
    p_offset: options.offset ?? 0,
  });

  if (error) throw error;
  return (data ?? []) as SequenceResetRecord[];
}

export async function loadAnalyticsSyncHealthHistory(
  branchId?: string,
  startDate?: string,
  endDate?: string
): Promise<SyncHealthRecord[]> {
  if (!supabase) throw new Error('Supabase is not configured.');

  const { data, error } = await supabase.rpc('get_analytics_sync_health_history', {
    p_branch_id: branchId || null,
    p_start_date: startDate || null,
    p_end_date: endDate || null,
  });

  if (error) throw error;
  return (data ?? []) as SyncHealthRecord[];
}

export async function logReportExport(options: {
  reportType: string;
  format: string;
  branchId?: string;
  dateRange?: string;
  recordCount?: number;
}): Promise<void> {
  if (!supabase) return;

  try {
    await supabase.rpc('admin_audit_report_export', {
      p_report_type: options.reportType,
      p_format: options.format,
      p_branch_id: options.branchId || null,
      p_date_range: options.dateRange || null,
      p_record_count: options.recordCount ?? 0,
    });
  } catch (err) {
    console.warn('Failed to audit report export:', err);
  }
}

/**
 * Compute SHA-256 hex string from plaintext string (browser and Node.js compatible).
 */
export async function sha256Hex(message: string): Promise<string> {
  const msgUint8 = new TextEncoder().encode(message.trim());
  const hashBuffer = await crypto.subtle.digest('SHA-256', msgUint8);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Load aggregated feedback metrics and CSAT / NPS indicators.
 */
export async function loadFeedbackSummary(options?: {
  branchId?: string;
  startDate?: string;
  endDate?: string;
}): Promise<FeedbackSummaryPayload> {
  if (!supabase) throw new Error('Supabase is not configured.');

  const { data, error } = await supabase.rpc('get_analytics_feedback_summary', {
    p_branch_id: options?.branchId && options.branchId !== 'all' ? options.branchId : null,
    p_start_date: options?.startDate || null,
    p_end_date: options?.endDate || null,
  });

  if (error) throw error;

  const row = Array.isArray(data) ? data[0] : data;
  if (!row) {
    return {
      total_responses: 0,
      avg_rating: 0,
      csat_score: 0,
      nps_score: 0,
      rating_breakdown: { stars_5: 0, stars_4: 0, stars_3: 0, stars_2: 0, stars_1: 0 },
      category_breakdown: { service_quality: 0, waiting_time: 0, staff_behavior: 0, facilities: 0 },
      daily_trends: [],
    };
  }

  const breakdown = row.rating_breakdown || {};
  const catBreakdown = row.category_breakdown || row.category_counts || {};

  return {
    total_responses: Number(row.total_responses ?? 0),
    avg_rating: Number(row.average_rating ?? row.avg_rating ?? 0),
    csat_score: Number(row.csat_percentage ?? row.csat_score ?? 0),
    nps_score: Number(row.nps_score ?? 0),
    rating_breakdown: {
      stars_5: Number(breakdown.stars_5 ?? row.rating_5_count ?? 0),
      stars_4: Number(breakdown.stars_4 ?? row.rating_4_count ?? 0),
      stars_3: Number(breakdown.stars_3 ?? row.rating_3_count ?? 0),
      stars_2: Number(breakdown.stars_2 ?? row.rating_2_count ?? 0),
      stars_1: Number(breakdown.stars_1 ?? row.rating_1_count ?? 0),
    },
    category_breakdown: {
      service_quality: Number(catBreakdown.service_quality ?? 0),
      waiting_time: Number(catBreakdown.waiting_time ?? 0),
      staff_behavior: Number(catBreakdown.staff_behavior ?? 0),
      facilities: Number(catBreakdown.facilities ?? 0),
      overall_experience: Number(catBreakdown.overall_experience ?? 0),
    },
    daily_trends: Array.isArray(row.daily_trend)
      ? row.daily_trend.map((d: any) => ({
          date: String(d.date || d.day || ''),
          total: Number(d.total_feedback || d.total || 0),
          avg_rating: Number(d.avg_rating || 0),
        }))
      : (row.daily_trends || []),
  };
}

/**
 * Load paginated list of feedback records.
 */
export async function loadFeedbackList(options?: {
  branchId?: string;
  rating?: number;
  category?: string;
  startDate?: string;
  endDate?: string;
  search?: string;
  limit?: number;
  offset?: number;
}): Promise<FeedbackRecord[]> {
  if (!supabase) throw new Error('Supabase is not configured.');

  const { data, error } = await supabase.rpc('get_analytics_feedback_list', {
    p_branch_id: options?.branchId && options.branchId !== 'all' ? options.branchId : null,
    p_dept_id: null,
    p_rating: options?.rating && options.rating > 0 ? options.rating : null,
    p_category: options?.category && options.category !== 'all' ? options.category : null,
    p_start_date: options?.startDate || null,
    p_end_date: options?.endDate || null,
    p_search: options?.search ? options.search.trim() : null,
    p_limit: options?.limit ?? 50,
    p_offset: options?.offset ?? 0,
  });

  if (error) throw error;

  const records = Array.isArray(data) ? data : (data?.records || []);
  const totalCount = Number(data?.total_records ?? records.length);

  return records.map((r: any) => ({
    id: r.id || r.feedback_id || crypto.randomUUID(),
    feedback_id: r.id || r.feedback_id,
    branch_id: r.branch_id,
    branch_name: r.branch_name || 'Branch',
    branch_code: r.branch_code || 'BRANCH',
    department_id: r.department_id,
    department_name: r.department_name || 'General Service',
    ticket_number: r.ticket_number || null,
    rating: r.rating !== null && r.rating !== undefined ? Number(r.rating) : null,
    categories: Array.isArray(r.categories) ? r.categories : (r.category ? [r.category] : ['overall_experience']),
    comments: r.comments || r.comment || null,
    comment: r.comments || r.comment || null,
    channel: r.channel || r.client_platform || 'mobile_qr',
    client_platform: r.client_platform || r.channel || 'mobile_qr',
    questionnaire_code: r.questionnaire_code || null,
    language: r.language || null,
    overall_score: r.overall_score !== null && r.overall_score !== undefined ? Number(r.overall_score) : null,
    is_complaint: Boolean(r.is_complaint),
    submitted_at: r.submitted_at || new Date().toISOString(),
    total_records: totalCount,
  }));
}

/**
 * Administrative action to revoke a compromised or expired QR tracking token.
 */
export async function adminRevokeQrToken(tokenHash: string, reason: string): Promise<QrRevokeResult> {
  if (!supabase) throw new Error('Supabase is not configured.');

  const { data, error } = await supabase.rpc('admin_revoke_qr_tracking_token', {
    p_token_hash: tokenHash.trim(),
    p_reason: reason.trim() || 'Manual administrative revocation',
  });

  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : data;
  return {
    revoked: Boolean(row?.success ?? row?.revoked),
    ticket_id: row?.ticket_id || null,
    message: row?.message || row?.error || 'Token revocation processed',
  };
}

/**
 * Public, unauthenticated endpoint to track live queue status by tracking token.
 */
export async function fetchPublicQueueStatus(token: string): Promise<PublicQueueTrackingData> {
  if (!supabase) throw new Error('Supabase is not configured.');
  const trimmed = token.trim();
  if (!trimmed) {
    return {
      found: false,
      valid: false,
      ticket_number: null,
      branch_name: null,
      branch_code: null,
      city: null,
      department_name: null,
      department_code: null,
      status: null,
      counter_number: null,
      counter_name: null,
      current_serving_ticket: null,
      currently_serving_ticket: null,
      queue_position: null,
      waiting_ahead: null,
      waiting_count: null,
      called_at: null,
      served_at: null,
      completed_at: null,
      last_updated_at: null,
      estimated_wait_minutes: null,
      feedback_submitted: false,
      is_cloud_cached: false,
      message: 'Tracking token is required',
      error: 'Tracking token is required',
    };
  }

  // Invoke rate-limited Edge Function exclusively (direct PostgREST RPC fallback removed per C-1)
  try {
    const { data, error } = await supabase.functions.invoke('public-queue-track', {
      body: { token: trimmed },
    });
    if (!error && data && typeof data.found === 'boolean') {
      const d = data;
      return {
        found: Boolean(d.found),
        valid: Boolean(d.found),
        ticket_number: d.ticket_number || null,
        branch_name: d.branch_name || null,
        branch_code: d.branch_code || null,
        city: d.city || null,
        department_name: d.department_name || null,
        department_code: d.department_code || null,
        status: d.status || null,
        counter_number: d.counter_number ?? null,
        counter_name: d.counter_name ?? null,
        current_serving_ticket: d.currently_serving_ticket || d.current_serving_ticket || null,
        currently_serving_ticket: d.currently_serving_ticket || d.current_serving_ticket || null,
        upcoming_tickets: Array.isArray(d.upcoming_tickets) ? d.upcoming_tickets : [],
        queue_position: d.queue_position ?? null,
        waiting_ahead: d.waiting_ahead ?? null,
        waiting_count: d.waiting_count ?? d.waiting_ahead ?? null,
        called_at: d.called_at || null,
        served_at: d.served_at || null,
        completed_at: d.completed_at || null,
        last_updated_at: d.last_updated_at || null,
        last_sync_at: d.last_sync_at || null,
        branch_is_connected: typeof d.branch_is_connected === 'boolean' ? d.branch_is_connected : undefined,
        qr_tracking_enabled: typeof d.qr_tracking_enabled === 'boolean' ? d.qr_tracking_enabled : undefined,
        estimated_wait_minutes: d.estimated_wait_minutes ?? null,
        feedback_submitted: Boolean(d.feedback_submitted),
        is_cloud_cached: Boolean(d.is_cloud_cached),
        message: d.error || d.message || null,
        error: d.error || null,
      };
    }

    const errMsg = error?.message || (data as Record<string, unknown> | null)?.error || 'Failed to retrieve queue tracking information';
    return {
      found: false,
      valid: false,
      ticket_number: null,
      branch_name: null,
      branch_code: null,
      city: null,
      department_name: null,
      department_code: null,
      status: null,
      counter_number: null,
      counter_name: null,
      current_serving_ticket: null,
      currently_serving_ticket: null,
      queue_position: null,
      waiting_ahead: null,
      waiting_count: null,
      called_at: null,
      served_at: null,
      completed_at: null,
      last_updated_at: null,
      estimated_wait_minutes: null,
      feedback_submitted: false,
      is_cloud_cached: false,
      message: String(errMsg),
      error: String(errMsg),
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : 'Unable to reach queue tracking service';
    return {
      found: false,
      valid: false,
      ticket_number: null,
      branch_name: null,
      branch_code: null,
      city: null,
      department_name: null,
      department_code: null,
      status: null,
      counter_number: null,
      counter_name: null,
      current_serving_ticket: null,
      currently_serving_ticket: null,
      queue_position: null,
      waiting_ahead: null,
      waiting_count: null,
      called_at: null,
      served_at: null,
      completed_at: null,
      last_updated_at: null,
      estimated_wait_minutes: null,
      feedback_submitted: false,
      is_cloud_cached: false,
      message: errMsg,
      error: errMsg,
    };
  }
}

/**
 * Public endpoint to submit citizen feedback linked to a tracking token.
 * Routes strictly through the rate-limited `public-feedback-submit` Edge Function (C-1).
 */
export async function submitPublicFeedback(payload: {
  token: string;
  rating: number;
  category?: string;
  comment?: string;
  clientPlatform?: string;
}): Promise<{ success: boolean; message: string; feedback_id?: string }> {
  if (!supabase) throw new Error('Supabase is not configured.');

  const category = payload.category || 'overall_experience';

  try {
    const { data, error } = await supabase.functions.invoke('public-feedback-submit', {
      body: {
        token: payload.token,
        rating: payload.rating,
        categories: [category],
        comments: payload.comment || null,
        channel: payload.clientPlatform === 'branch_kiosk' ? 'dispenser_kiosk' : 'mobile_qr',
      },
    });

    if (!error && data && typeof data.success === 'boolean') {
      return {
        success: Boolean(data.success),
        message: data.message || (data.success ? 'Feedback submitted successfully' : data.error || 'Submission failed'),
        feedback_id: data.feedback_id,
      };
    }

    return {
      success: false,
      message: error?.message || (data as Record<string, unknown> | null)?.error?.toString() || 'Feedback submission failed',
    };
  } catch (err) {
    return {
      success: false,
      message: err instanceof Error ? err.message : 'Unable to submit feedback right now',
    };
  }
}

// ============================================================================
// Final Architecture Directive Functions: Branch & Installation Lifecycle
// ============================================================================

export async function adminToggleBranchQrTracking(
  branchId: string,
  enabled: boolean
): Promise<Branch> {
  if (!supabase) throw new Error('Supabase is not configured.');
  const { data, error } = await supabase.rpc('admin_toggle_branch_qr_tracking', {
    p_branch_id: branchId,
    p_enabled: enabled,
  });
  if (error) throw error;
  return data as Branch;
}

export async function adminGenerateBranchActivationCode(
  branchId: string,
  expiresHours: number = 24
): Promise<{
  code_id: string;
  raw_code: string;
  code_prefix: string;
  branch_id: string;
  branch_code: string;
  expires_at: string;
}> {
  if (!supabase) throw new Error('Supabase is not configured.');
  const { data, error } = await supabase.rpc('admin_generate_branch_activation_code', {
    p_branch_id: branchId,
    p_expires_hours: expiresHours,
  });
  if (error) throw error;
  return data as {
    code_id: string;
    raw_code: string;
    code_prefix: string;
    branch_id: string;
    branch_code: string;
    expires_at: string;
  };
}

export async function adminRevokeBranchActivationCode(
  codeId: string,
  reason: string = 'Revoked by administrator'
): Promise<boolean> {
  if (!supabase) throw new Error('Supabase is not configured.');
  const { data, error } = await supabase.rpc('admin_revoke_branch_activation_code', {
    p_code_id: codeId,
    p_reason: reason,
  });
  if (error) throw error;
  return Boolean(data);
}

export async function loadBranchActivationCodes(
  branchId: string
): Promise<BranchActivationCode[]> {
  if (!supabase) throw new Error('Supabase is not configured.');
  const { data, error } = await supabase.rpc('get_branch_activation_codes', {
    p_branch_id: branchId,
  });
  if (error) throw error;
  return (data ?? []) as BranchActivationCode[];
}

export async function adminRegisterBranchInstallation(
  branchId: string,
  installationCode: string,
  displayName: string,
  rawApiKey: string
): Promise<BranchInstallation> {
  if (!supabase) throw new Error('Supabase is not configured.');
  const { data, error } = await supabase.rpc('admin_register_branch_installation', {
    p_branch_id: branchId,
    p_installation_code: installationCode,
    p_display_name: displayName,
    p_raw_api_key: rawApiKey,
  });
  if (error) throw error;
  return data as BranchInstallation;
}

export async function adminRotateInstallationKey(
  installationId: string,
  newRawApiKey: string
): Promise<BranchInstallation> {
  if (!supabase) throw new Error('Supabase is not configured.');
  const { data, error } = await supabase.rpc('admin_rotate_installation_key', {
    p_installation_id: installationId,
    p_new_raw_api_key: newRawApiKey,
  });
  if (error) throw error;
  return data as BranchInstallation;
}

export async function adminSuspendBranchInstallation(
  installationId: string,
  reason: string = 'Suspended by administrator'
): Promise<BranchInstallation> {
  if (!supabase) throw new Error('Supabase is not configured.');
  const { data, error } = await supabase.rpc('admin_suspend_branch_installation', {
    p_installation_id: installationId,
    p_reason: reason,
  });
  if (error) throw error;
  return data as BranchInstallation;
}

export async function adminRevokeBranchInstallation(
  installationId: string,
  reason: string
): Promise<BranchInstallation> {
  if (!supabase) throw new Error('Supabase is not configured.');
  const { data, error } = await supabase.rpc('admin_revoke_branch_installation', {
    p_installation_id: installationId,
    p_reason: reason,
  });
  if (error) throw error;
  return data as BranchInstallation;
}

export async function adminReactivateBranchInstallation(
  installationId: string,
  reason?: string,
  newRawApiKey?: string
): Promise<BranchInstallation> {
  if (!supabase) throw new Error('Supabase is not configured.');
  const params: Record<string, unknown> = {
    p_installation_id: installationId,
  };
  if (reason && reason.trim()) {
    params.p_reason = reason.trim();
  }
  if (newRawApiKey && newRawApiKey.trim()) {
    params.p_new_raw_api_key = newRawApiKey.trim();
  }
  const { data, error } = await supabase.rpc('admin_reactivate_branch_installation', params);
  if (error) throw error;
  return data as BranchInstallation;
}

