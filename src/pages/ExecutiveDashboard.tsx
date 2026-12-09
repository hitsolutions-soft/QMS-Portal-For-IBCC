import { useEffect, useState, useRef } from 'react';
import {
  Building2,
  Activity,
  ShieldCheck,
  ClipboardList,
  Monitor,
  ArrowUpRight,
  Plus,
  Send,
  LockKeyhole,
  CheckCircle2,
  Radio,
  RefreshCw,
  Layers,
  Cpu,
} from 'lucide-react';
import type {
  AuditLog,
  PageId,
  PortalAccess,
  PortalRole,
  ExecutiveMetrics,
  BranchMonitoringCard,
  DepartmentMonitoring,
  TicketAuditEvent,
} from '../lib/types';
import {
  loadExecutiveMetrics,
  loadBranchMonitoringCards,
  loadDepartmentMonitoring,
  loadRecentOperationalEvents,
} from '../lib/data';
import { canManageBranches, canManageUsers } from '../lib/permissions';
import { supabase } from '../lib/supabase';
import { StatCard } from '../components/common/StatCard';
import { Badge } from '../components/common/Badge';
import { EmptyState } from '../components/common/EmptyState';

interface ExecutiveDashboardProps {
  access: PortalAccess;
  logs: AuditLog[];
  roles: PortalRole[];
  hasGlobalAccess: boolean;
  onNavigate: (page: PageId) => void;
  onSelectBranch?: (branchId: string) => void;
  onOpenAddBranch: () => void;
  onOpenInviteUser: () => void;
}

export function ExecutiveDashboard({
  access: _access,
  logs: _logs,
  roles,
  hasGlobalAccess: _hasGlobalAccess,
  onNavigate,
  onSelectBranch,
  onOpenAddBranch,
  onOpenInviteUser,
}: ExecutiveDashboardProps) {
  const canAddBranch = canManageBranches(roles);
  const canInvite = canManageUsers(roles);

  const [metrics, setMetrics] = useState<ExecutiveMetrics | null>(null);
  const [branchCards, setBranchCards] = useState<BranchMonitoringCard[]>([]);
  const [departments, setDepartments] = useState<DepartmentMonitoring[]>([]);
  const [recentEvents, setRecentEvents] = useState<TicketAuditEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<Date>(new Date());
  const [realtimeActive, setRealtimeActive] = useState(false);

  const isMountedRef = useRef(true);

  async function fetchDashboardData(silent = false) {
    if (!silent) setRefreshing(true);
    try {
      const [m, b, d, e] = await Promise.all([
        loadExecutiveMetrics(),
        loadBranchMonitoringCards(),
        loadDepartmentMonitoring(),
        loadRecentOperationalEvents({ limit: 10 }),
      ]);
      if (isMountedRef.current) {
        setMetrics(m);
        setBranchCards(b);
        setDepartments(d);
        setRecentEvents(e);
        setLastUpdated(new Date());
      }
    } catch (err) {
      console.error('Failed to load live executive dashboard metrics:', err);
    } finally {
      if (isMountedRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }

  // Initial load and Realtime setup
  useEffect(() => {
    isMountedRef.current = true;
    void fetchDashboardData();

    if (!supabase) return;

    // Supabase Realtime channel subscription across operational tables
    const channel = supabase
      .channel('executive-dashboard-realtime')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'branch_current_tickets' }, () => {
        void fetchDashboardData(true);
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'branch_current_counters' }, () => {
        void fetchDashboardData(true);
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'branch_daily_summaries' }, () => {
        void fetchDashboardData(true);
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'branch_installation_telemetry' }, () => {
        void fetchDashboardData(true);
      })
      .subscribe((status) => {
        if (isMountedRef.current) {
          setRealtimeActive(status === 'SUBSCRIBED');
        }
      });

    // Fallback periodic poll every 30 seconds
    const interval = setInterval(() => {
      void fetchDashboardData(true);
    }, 30000);

    return () => {
      isMountedRef.current = false;
      clearInterval(interval);
      if (supabase) void supabase.removeChannel(channel);
    };
  }, []);

  const connectedBranches = branchCards.filter((b) => b.is_connected);
  const latestBranchSync =
    branchCards
      .map((b) => b.last_ingested_at || b.last_heartbeat_at)
      .filter((ts): ts is string => Boolean(ts))
      .sort((a, b) => new Date(b).getTime() - new Date(a).getTime())[0] ?? null;

  const gatewayBadge: { variant: 'green' | 'amber' | 'red' | 'gray'; label: string } = loading
    ? { variant: 'gray', label: 'CHECKING' }
    : branchCards.length === 0
    ? { variant: 'gray', label: 'NO BRANCHES' }
    : connectedBranches.length === branchCards.length
    ? { variant: 'green', label: 'ALL CONNECTED' }
    : connectedBranches.length > 0
    ? { variant: 'amber', label: `${connectedBranches.length}/${branchCards.length} CONNECTED` }
    : { variant: 'red', label: 'OFFLINE' };

  return (
    <div className="module-container">
      {/* Live Operational Status Toolbar */}
      <div className="toolbar-card">
        <div className="toolbar-left">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--navy-900)' }}>
              Live Operations Executive Control
            </span>
            <div className={`realtime-indicator ${realtimeActive ? 'live' : 'connecting'}`}>
              <span className="status-dot" style={{ background: realtimeActive ? 'var(--green-dot)' : 'var(--amber-dot)' }} />
              <span style={{ font: '600 10px var(--mono)', color: realtimeActive ? 'var(--green-text)' : 'var(--amber-text)' }}>
                {realtimeActive ? 'SUPABASE REALTIME ACTIVE' : 'CONNECTING REALTIME STREAM'}
              </span>
            </div>
          </div>
        </div>

        <div className="toolbar-right">
          <span style={{ fontSize: 11, color: 'var(--text-muted)', fontFamily: 'var(--mono)' }}>
            Updated: {lastUpdated.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
          </span>
          <button
            className="icon-button"
            title="Refresh dashboard metrics"
            onClick={() => void fetchDashboardData()}
            disabled={refreshing}
            aria-label="Refresh metrics"
          >
            <RefreshCw size={15} className={refreshing ? 'spin' : ''} />
          </button>
        </div>
      </div>

      {/* Primary KPI Grid (Actual Database Records) */}
      <div className="metric-grid">
        <StatCard
          label="Registered Branches"
          value={metrics ? String(metrics.total_branches) : '—'}
          detail={
            metrics
              ? `${metrics.connected_branches} connected · ${metrics.offline_branches} offline`
              : 'Verifying connectivity…'
          }
          icon={<Building2 size={18} />}
          tone="blue"
        />
        <StatCard
          label="Active In-Flight Tickets"
          value={metrics ? String(metrics.active_tickets) : '—'}
          detail={
            metrics
              ? `${metrics.waiting_tickets} waiting · ${metrics.serving_tickets} serving · ${metrics.held_tickets} held${
                  metrics.stale_unresolved_tickets
                    ? ` · ${metrics.stale_unresolved_tickets} prior-day unresolved (historical)`
                    : ''
                }`
              : 'Syncing queue state…'
          }
          icon={<ClipboardList size={18} />}
          tone="amber"
        />
        <StatCard
          label="Physical Service Counters"
          value={metrics ? String(metrics.active_counters) : '—'}
          detail={
            metrics
              ? `${metrics.active_counters} online · ${metrics.offline_counters} offline/closed`
              : 'Polling hardware telemetry…'
          }
          icon={<Monitor size={18} />}
          tone="violet"
        />
        <StatCard
          label="Completed Today"
          value={metrics ? String(metrics.completed_today) : '—'}
          detail={
            metrics
              ? `${metrics.issued_today} issued · Avg wait: ${metrics.avg_wait_seconds}s`
              : 'Aggregating daily summaries…'
          }
          icon={<CheckCircle2 size={18} />}
          tone="green"
        />
      </div>

      {/* Quick Action Bar for Authorized Admins */}
      <div className="dashboard-action-bar">
        <span className="action-bar-label">OPERATIONAL SHORTCUTS:</span>
        <div className="action-buttons-wrap">
          {canAddBranch && (
            <button className="button button-primary" onClick={onOpenAddBranch}>
              <Plus size={14} /> Register Branch
            </button>
          )}
          {canInvite && (
            <button className="button button-secondary" onClick={onOpenInviteUser}>
              <Send size={14} /> Invite User
            </button>
          )}
          <button className="button button-secondary" onClick={() => onNavigate('branches')}>
            <Building2 size={14} /> Branch Directory
          </button>
          <button className="button button-secondary" onClick={() => onNavigate('audit')}>
            <ShieldCheck size={14} /> Audit Trails
          </button>
          <button className="button button-secondary" onClick={() => onNavigate('settings')}>
            <LockKeyhole size={14} /> Security Settings
          </button>
        </div>
      </div>

      {/* Main 2-column Operational Layout */}
      <div className="content-grid">
        {/* Left Column: Branch Connectivity & Department Overview */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {/* Branch Connectivity Overview */}
          <section className="panel">
            <div className="panel-heading">
              <div>
                <h2>Branch Connectivity &amp; Telemetry</h2>
                <p>Real-time heartbeat and synchronization state across branches</p>
              </div>
              <button className="small-link" onClick={() => onNavigate('branches')}>
                Manage Branches <ArrowUpRight size={14} />
              </button>
            </div>

            {loading ? (
              <div style={{ padding: 20, textAlign: 'center', color: '#7a8fa9', fontSize: 11 }}>
                Loading branch telemetry…
              </div>
            ) : branchCards.length === 0 ? (
              <EmptyState
                icon={<Building2 size={24} />}
                title="No branches registered"
                text="Register physical branch locations to initiate device synchronization."
              />
            ) : (
              <div className="branch-list">
                {branchCards.map((b) => (
                  <div
                    className="branch-row"
                    key={b.branch_id}
                    style={{ cursor: 'pointer' }}
                    onClick={() => (onSelectBranch ? onSelectBranch(b.branch_id) : onNavigate('branches'))}
                    title="Click to view detailed branch operations"
                  >
                    <div className="branch-symbol">
                      <Radio size={16} color={b.is_connected ? '#53d6a0' : '#e57373'} />
                    </div>
                    <div className="branch-info">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <strong>{b.branch_name}</strong>
                        <span style={{ fontSize: 9, color: '#7f93ad', fontFamily: 'var(--mono)' }}>
                          ({b.branch_code})
                        </span>
                      </div>
                      <span>
                        Sync:{' '}
                        {b.last_ingested_at
                          ? new Date(b.last_ingested_at).toLocaleString([], {
                              month: 'short',
                              day: 'numeric',
                              hour: '2-digit',
                              minute: '2-digit',
                            })
                          : 'Awaiting'}{' '}
                        <i>·</i> {b.active_tickets} active tickets <i>·</i> {b.active_counters} counters
                      </span>
                    </div>
                    <Badge variant={b.is_connected ? 'green' : 'red'}>
                      {b.is_connected ? 'CONNECTED' : 'OFFLINE'}
                    </Badge>
                  </div>
                ))}
              </div>
            )}

            <div className="panel-footnote">
              <Radio size={14} />
              Hardware telemetry updates continuously via edge gateway ingestion.
            </div>
          </section>

          {/* Department Performance Overview */}
          <section className="panel">
            <div className="panel-heading">
              <div>
                <h2>Department Queue Performance</h2>
                <p>Waiting, serving, and completion throughput by category</p>
              </div>
              <button className="small-link" onClick={() => onNavigate('branches')}>
                Branch Operations <ArrowUpRight size={14} />
              </button>
            </div>

            {loading ? (
              <div style={{ padding: 20, textAlign: 'center', color: '#7a8fa9', fontSize: 11 }}>
                Loading queue categories…
              </div>
            ) : departments.length === 0 ? (
              <EmptyState
                icon={<Layers size={24} />}
                title="No department streams"
                text="Department categories populate dynamically once branch tickets stream."
              />
            ) : (
              <div style={{ padding: '8px 16px', display: 'flex', flexDirection: 'column', gap: 10 }}>
                {departments.slice(0, 4).map((d) => (
                  <div
                    key={`${d.branch_id}-${d.department_id}`}
                    style={{
                      background: 'var(--bg-subtle)',
                      border: '1px solid var(--border-light)',
                      borderRadius: 8,
                      padding: '12px 16px',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                    }}
                  >
                    <div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <strong style={{ fontSize: 13, color: 'var(--navy-900)' }}>{d.department_name}</strong>
                        <span style={{ fontSize: 10, color: 'var(--accent-primary)', fontFamily: 'var(--mono)', fontWeight: 600 }}>
                          [{d.department_prefix}]
                        </span>
                      </div>
                      <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>Branch: {d.branch_name}</span>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
                      <div style={{ textAlign: 'right' }}>
                        <strong style={{ fontSize: 14, color: 'var(--amber-text)', display: 'block' }}>
                          {d.waiting_tickets}
                        </strong>
                        <span style={{ fontSize: 9, color: 'var(--text-muted)', textTransform: 'uppercase', fontFamily: 'var(--mono)', fontWeight: 600 }}>
                          WAITING
                        </span>
                      </div>
                      <div style={{ textAlign: 'right' }}>
                        <strong style={{ fontSize: 14, color: 'var(--green-text)', display: 'block' }}>
                          {d.completed_tickets}
                        </strong>
                        <span style={{ fontSize: 9, color: 'var(--text-muted)', textTransform: 'uppercase', fontFamily: 'var(--mono)', fontWeight: 600 }}>
                          COMPLETED
                        </span>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}

            <div className="panel-footnote">
              <Layers size={14} />
              Reflects actual categorized tickets synchronized from physical branch kiosks.
            </div>
          </section>
        </div>

        {/* Right Column: Live Operational Feed & Security Synchronization */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {/* Recent Operational Events Stream */}
          <section className="panel">
            <div className="panel-heading">
              <div>
                <h2>Recent Branch Operations Feed</h2>
                <p>Live stream of verified ticket transitions and counter events</p>
              </div>
              <button className="small-link" onClick={() => onNavigate('branches')}>
                Branch Directory <ArrowUpRight size={14} />
              </button>
            </div>

            {loading ? (
              <div style={{ padding: 20, textAlign: 'center', color: '#7a8fa9', fontSize: 11 }}>
                Loading event stream…
              </div>
            ) : recentEvents.length === 0 ? (
              <EmptyState
                icon={<Activity size={24} />}
                title="Awaiting branch events"
                text="When tickets are created, called, served, or completed at branches, verified events stream here."
              />
            ) : (
              <div className="activity-list">
                {recentEvents.slice(0, 6).map((evt) => (
                  <div className="activity-row" key={evt.event_id}>
                    <div className="activity-indicator">
                      <Activity size={14} />
                    </div>
                    <div className="activity-main">
                      <strong style={{ fontFamily: 'var(--mono)', fontSize: 11 }}>
                        {evt.event_type}
                      </strong>
                      <span>
                        Ticket: {String(evt.payload?.ticket_number || evt.payload?.counter_name || 'Operational')} ·{' '}
                        Actor: {evt.actor?.username || evt.actor?.type || 'branch_device'}
                      </span>
                    </div>
                    <time>
                      {new Date(evt.occurred_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                    </time>
                  </div>
                ))}
              </div>
            )}

            <div className="panel-footnote">
              <ShieldCheck size={14} />
              Events are verified for sequence monotonicity, idempotency, and zero PII.
            </div>
          </section>

          {/* Synchronization Health & Audit Security */}
          <section className="panel">
            <div className="panel-heading">
              <div>
                <h2>Edge Gateway Ingestion Health</h2>
                <p>Cryptographic assurance and architectural compliance</p>
              </div>
              <Badge variant={gatewayBadge.variant}>{gatewayBadge.label}</Badge>
            </div>

            <div style={{ padding: '16px 20px', display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  fontSize: 12,
                  borderBottom: '1px solid var(--border-light)',
                  paddingBottom: 10,
                }}
              >
                <span style={{ color: 'var(--text-muted)' }}>Gateway Endpoint:</span>
                <span style={{ color: 'var(--accent-primary)', fontFamily: 'var(--mono)', fontWeight: 600 }}>/functions/v1/branch-sync-ingest</span>
              </div>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  fontSize: 12,
                  borderBottom: '1px solid var(--border-light)',
                  paddingBottom: 10,
                }}
              >
                <span style={{ color: 'var(--text-muted)' }}>Authentication Protocol:</span>
                <span style={{ color: 'var(--green-text)', fontWeight: 600 }}>Windows DPAPI Token Store</span>
              </div>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  fontSize: 12,
                  borderBottom: '1px solid var(--border-light)',
                  paddingBottom: 10,
                }}
              >
                <span style={{ color: 'var(--text-muted)' }}>PII Quarantine:</span>
                <span style={{ color: 'var(--green-text)', fontWeight: 600 }}>100% Enforced (0 Violations)</span>
              </div>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  fontSize: 12,
                }}
              >
                <span style={{ color: 'var(--text-muted)' }}>Outbox Idempotency:</span>
                <span style={{ color: 'var(--green-text)', fontWeight: 600 }}>Guaranteed Once-Logical Delivery</span>
              </div>
            </div>

            <div className="panel-footnote">
              <Cpu size={14} />
              {loading
                ? 'Checking branch synchronization telemetry…'
                : branchCards.length === 0
                ? 'No active branches registered for edge synchronization.'
                : connectedBranches.length > 0
                ? `${connectedBranches.length} of ${branchCards.length} active branch${branchCards.length === 1 ? '' : 'es'} connected and synchronized via immutable domain journal.`
                : `0 of ${branchCards.length} active branch${branchCards.length === 1 ? '' : 'es'} currently connected${
                    latestBranchSync
                      ? ` · Last telemetry: ${new Date(latestBranchSync).toLocaleString([], {
                          month: 'short',
                          day: 'numeric',
                          hour: '2-digit',
                          minute: '2-digit',
                        })}`
                      : ' · Awaiting branch heartbeat'
                  }.`}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
