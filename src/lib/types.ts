export type GlobalRole = 'super_admin' | 'head_office_admin' | 'head_office_auditor';
export type BranchRole = 'branch_manager' | 'branch_operator';
export type PortalRole = GlobalRole | BranchRole;

export type BranchStatus = 'active' | 'inactive' | 'maintenance';

export interface Branch {
  id: string;
  code: string;
  name: string;
  status: BranchStatus;
  timezone: string;
  qr_tracking_enabled?: boolean;
  created_by?: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface BranchMembership {
  branch_id: string;
  role: BranchRole;
  is_active: boolean;
  branch_name?: string;
  branch_code?: string;
}

export interface AuditLog {
  id: string;
  branch_id: string | null;
  actor_user_id: string | null;
  actor_type: 'user' | 'branch_device' | 'system';
  action: string;
  resource_type: string;
  resource_id: string | null;
  outcome: 'success' | 'denied' | 'failure';
  metadata: Record<string, unknown>;
  created_at: string;
}

export interface PortalUser {
  id: string;
  email: string;
  display_name: string;
  is_active: boolean;
  created_at: string;
  updated_at: string;
  global_roles: GlobalRole[];
  branch_memberships: Array<{
    branch_id: string;
    branch_name: string;
    branch_code: string;
    role: BranchRole;
    is_active: boolean;
  }>;
}

export interface PortalAccess {
  globalRoles: GlobalRole[];
  memberships: BranchMembership[];
  branches: Branch[];
}

export type PageId =
  | 'dashboard'
  | 'branches'
  | 'reports'
  | 'analytics'
  | 'feedback'
  | 'users'
  | 'settings'
  | 'audit';

export interface BranchActivationCode {
  id: string;
  branch_id: string;
  code_prefix: string;
  status: 'pending' | 'used' | 'expired' | 'revoked';
  created_at: string;
  expires_at: string;
  used_at: string | null;
  revocation_reason: string | null;
}

export interface ExecutiveMetrics {
  total_branches: number;
  active_branches: number;
  connected_branches: number;
  offline_branches: number;
  active_tickets: number;
  waiting_tickets: number;
  serving_tickets: number;
  held_tickets: number;
  stale_unresolved_tickets?: number;
  active_counters: number;
  offline_counters: number;
  completed_today: number;
  skipped_today: number;
  issued_today: number;
  avg_wait_seconds: number;
}

export interface BranchMonitoringCard {
  branch_id: string;
  branch_code: string;
  branch_name: string;
  branch_status: BranchStatus;
  timezone: string;
  is_connected: boolean;
  last_heartbeat_at: string | null;
  last_ingested_at: string | null;
  last_ip_address: string | null;
  installation_id: string | null;
  installation_code: string | null;
  installation_display_name: string | null;
  total_departments: number;
  total_counters: number;
  active_counters: number;
  active_tickets: number;
  waiting_tickets: number;
  serving_tickets: number;
  completed_today: number;
  /**
   * Dispenser UI activity, reported by the branch server with each heartbeat and
   * kept separate from server connectivity (`is_connected`):
   * - active / inactive: the server is online and reports a Dispenser window open / none open
   * - unknown: the server is offline, so Dispenser activity cannot be known
   * - not_reported: the server is online but its software does not report UI activity
   */
  dispenser_state?: DispenserState;
  active_dispensers?: number | null;
  dispenser_last_active_at?: string | null;
}

export type DispenserState = 'active' | 'inactive' | 'unknown' | 'not_reported';

export interface DepartmentMonitoring {
  branch_id: string;
  branch_name: string;
  department_id: string;
  department_name: string;
  department_prefix: string;
  department_code: string;
  waiting_tickets: number;
  serving_tickets: number;
  completed_tickets: number;
  skipped_tickets: number;
  held_tickets: number;
  active_counters: number;
  avg_wait_seconds: number;
  currently_serving_tickets: string[];
}

export interface CounterMonitoring {
  branch_id: string;
  branch_name: string;
  counter_id: string;
  counter_number: number;
  counter_name: string;
  department_id: string | null;
  department_name: string;
  department_prefix: string;
  operator_username: string | null;
  current_ticket_id: string | null;
  current_ticket_number: string | null;
  status: 'online' | 'serving' | 'paused' | 'offline' | 'closed';
  is_online: boolean;
  last_seen_at: string;
  offline_duration_seconds: number;
}

export interface TicketCentralRecord {
  branch_id: string;
  branch_name: string;
  ticket_id: string;
  ticket_number: string;
  department_id: string;
  department_name: string;
  department_prefix: string;
  counter_id: string | null;
  counter_name: string;
  counter_number: number | null;
  status: 'waiting' | 'called' | 'serving' | 'completed' | 'skipped' | 'held' | 'transferred' | 'pending' | 'cleared';
  priority: string;
  call_count: number;
  issued_at: string;
  called_at: string | null;
  served_at: string | null;
  completed_at: string | null;
  total_records: number;
}

export interface TicketAuditEvent {
  event_id: string;
  event_type: string;
  occurred_at: string;
  ingested_at: string;
  actor: {
    type?: string;
    username?: string;
    id?: string;
  };
  payload: Record<string, unknown>;
  metadata: Record<string, unknown>;
}

export interface CounterHistoryEvent {
  event_id: string;
  event_type: string;
  occurred_at: string;
  ingested_at: string;
  actor: {
    type?: string;
    username?: string;
  };
  payload: Record<string, unknown>;
}

export interface BranchInstallation {
  id: string;
  branch_id: string;
  branch_code?: string;
  branch_name?: string;
  installation_code: string;
  display_name: string;
  status: 'active' | 'suspended' | 'revoked';
  api_key_prefix: string;
  registered_at: string;
  last_heartbeat_at: string | null;
  last_ingested_at: string | null;
  last_ip_address: string | null;
  suspended_at?: string | null;
  suspension_reason?: string | null;
  revoked_at?: string | null;
  revocation_reason?: string | null;
}

// ============================================================================
// Phase 05: Historical Analytics & Reporting Types
// ============================================================================

export interface AnalyticsExecutiveSummary {
  start_date: string;
  end_date: string;
  total_issued: number;
  total_called: number;
  total_served: number;
  total_completed: number;
  total_skipped: number;
  total_held: number;
  total_cancelled: number;
  total_transferred: number;
  completion_rate: number;
  avg_wait_seconds: number;
  avg_service_seconds: number;
  p50_wait_seconds: number;
  p75_wait_seconds: number;
  p90_wait_seconds: number;
  p95_wait_seconds: number;
  sla_breach_count: number;
  sla_compliance_rate: number;
}

export interface DailyTrendPoint {
  summary_date: string;
  issued: number;
  called: number;
  served: number;
  completed: number;
  skipped: number;
  held: number;
  avg_wait_seconds: number;
  avg_service_seconds: number;
}

export interface AnalyticsExecutivePayload {
  summary: AnalyticsExecutiveSummary;
  daily_trends: DailyTrendPoint[];
  generation_time: string;
  data_freshness_time: string;
}

export interface BranchComparisonRecord {
  branch_id: string;
  branch_code: string;
  branch_name: string;
  total_issued: number;
  total_completed: number;
  total_skipped: number;
  total_held: number;
  total_transferred: number;
  total_cancelled: number;
  completion_rate: number;
  avg_wait_seconds: number;
  p90_wait_seconds: number;
  avg_service_seconds: number;
  sla_breach_count: number;
  sla_compliance_rate: number;
  active_counters: number;
  peak_hour: string;
}

export interface DepartmentWorkloadRecord {
  branch_id: string;
  branch_name: string;
  department_id: string;
  department_name: string;
  department_prefix: string;
  department_code: string;
  total_issued: number;
  total_completed: number;
  total_skipped: number;
  total_held: number;
  total_transferred: number;
  completion_rate: number;
  avg_wait_seconds: number;
  p90_wait_seconds: number;
  avg_service_seconds: number;
  active_counters: number;
  workload_percentage: number;
}

export interface CounterUtilizationRecord {
  branch_id: string;
  branch_name: string;
  counter_id: string;
  counter_number: number;
  counter_name: string;
  department_name: string;
  department_prefix: string;
  operator_username: string;
  tickets_served: number;
  total_service_seconds: number;
  avg_service_seconds: number;
  status: string;
  is_online: boolean;
  last_seen_at: string | null;
}

export interface TicketLifecycleRecord {
  ticket_id: string;
  branch_id: string;
  branch_name: string;
  ticket_number: string;
  department_name: string;
  department_prefix: string;
  counter_name: string;
  counter_number: number | null;
  status: string;
  priority: string;
  call_count: number;
  issued_at: string;
  called_at: string | null;
  served_at: string | null;
  completed_at: string | null;
  wait_duration_seconds: number | null;
  service_duration_seconds: number | null;
  total_duration_seconds: number | null;
  total_records: number;
}

export interface SequenceResetRecord {
  event_id: string;
  branch_id: string;
  branch_name: string;
  event_type: string;
  occurred_at: string;
  ingested_at: string;
  actor_username: string;
  actor_type: string;
  reset_reason: string;
  previous_sequence: string;
  new_sequence: string;
  client_ip: string | null;
  total_records: number;
}

export interface SyncHealthRecord {
  branch_id: string;
  branch_name: string;
  branch_code: string;
  installation_id: string;
  installation_code: string;
  display_name: string;
  status: string;
  is_connected: boolean;
  last_heartbeat_at: string | null;
  last_ingested_at: string | null;
  heartbeat_latency_seconds: number | null;
  events_ingested_period: number;
  last_ip_address: string | null;
}

export interface FeedbackSummaryPayload {
  total_responses: number;
  avg_rating: number;
  csat_score: number;
  nps_score: number;
  rating_breakdown: {
    stars_5: number;
    stars_4: number;
    stars_3: number;
    stars_2: number;
    stars_1: number;
  };
  category_breakdown: {
    service_quality: number;
    waiting_time: number;
    staff_behavior: number;
    facilities: number;
    overall_experience?: number;
  };
  daily_trends: Array<{
    date: string;
    total: number;
    avg_rating: number;
  }>;
}

export interface FeedbackRecord {
  id: string;
  feedback_id?: string;
  branch_id: string;
  branch_name: string;
  branch_code: string;
  department_id?: string;
  department_name: string;
  ticket_number: string | null;
  rating: number | null;
  categories: string[];
  category?: string;
  comments: string | null;
  comment?: string | null;
  channel: string;
  client_platform?: string;
  questionnaire_code?: string | null;
  language?: string | null;
  overall_score?: number | null;
  is_complaint?: boolean;
  submitted_at: string;
  ingested_at?: string;
  total_records?: number;
}

export interface PublicQueueTrackingData {
  found: boolean;
  valid?: boolean;
  ticket_number: string | null;
  branch_name: string | null;
  branch_code: string | null;
  city?: string | null;
  department_name: string | null;
  department_code?: string | null;
  status: 'waiting' | 'called' | 'serving' | 'completed' | 'skipped' | 'held' | 'cancelled' | string | null;
  counter_number?: number | null;
  counter_name?: string | null;
  current_serving_ticket?: string | null;
  currently_serving_ticket?: string | null;
  upcoming_tickets?: string[];
  queue_position: number | null;
  waiting_ahead?: number | null;
  waiting_count?: number | null;
  called_at: string | null;
  served_at: string | null;
  completed_at: string | null;
  last_updated_at: string | null;
  last_sync_at?: string | null;
  branch_is_connected?: boolean;
  qr_tracking_enabled?: boolean;
  estimated_wait_minutes: number | null;
  feedback_submitted?: boolean;
  is_cloud_cached?: boolean;
  error?: string | null;
  message?: string | null;
}

export interface QrRevokeResult {
  revoked: boolean;
  ticket_id: string | null;
  message: string;
}

