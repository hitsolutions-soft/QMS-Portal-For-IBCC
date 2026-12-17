import { useEffect, useState, useRef } from 'react';
import {
  Activity,
  Building2,
  Radio,
  Monitor,
  Users,
  Clock3,
  CheckCircle2,
  RefreshCw,
  Layers,
  ArrowUpRight,
} from 'lucide-react';
import type {
  PortalAccess,
  BranchMonitoringCard,
  DepartmentMonitoring,
  CounterMonitoring,
} from '../lib/types';
import {
  loadBranchMonitoringCards,
  loadDepartmentMonitoring,
  loadCounterMonitoring,
} from '../lib/data';
import { supabase } from '../lib/supabase';
import { getKarachiDateString } from '../lib/operationalDate';
import { StatCard } from '../components/common/StatCard';
import { Badge } from '../components/common/Badge';
import { EmptyState } from '../components/common/EmptyState';
import { dispenserStatusLabel, serverStatusLabel } from '../lib/connectivityLabels';
import { BranchDetailModal } from '../components/modals/BranchDetailModal';
import { CounterDetailModal } from '../components/modals/CounterDetailModal';

interface LiveOperationsProps {
  access: PortalAccess;
  hasGlobalAccess: boolean;
}

type LiveTab = 'branches' | 'departments' | 'counters';

export function LiveOperations({ access, hasGlobalAccess: _hasGlobalAccess }: LiveOperationsProps) {
  const [activeTab, setActiveTab] = useState<LiveTab>('branches');
  const [selectedBranchId, setSelectedBranchId] = useState<string>('all');
  const [selectedDate, setSelectedDate] = useState<string>(() => getKarachiDateString());

  const [branches, setBranches] = useState<BranchMonitoringCard[]>([]);
  const [departments, setDepartments] = useState<DepartmentMonitoring[]>([]);
  const [counters, setCounters] = useState<CounterMonitoring[]>([]);

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<Date>(new Date());
  const [realtimeActive, setRealtimeActive] = useState(false);

  // Modal dialog states
  const [selectedBranchForModal, setSelectedBranchForModal] = useState<BranchMonitoringCard | null>(null);
  const [selectedCounterForModal, setSelectedCounterForModal] = useState<CounterMonitoring | null>(null);

  const isMountedRef = useRef(true);

  async function loadData(silent = false) {
    if (!silent) setRefreshing(true);
    try {
      const bFilter = selectedBranchId === 'all' ? undefined : selectedBranchId;
      const [bRes, dRes, cRes] = await Promise.all([
        loadBranchMonitoringCards(),
        loadDepartmentMonitoring(bFilter, selectedDate),
        loadCounterMonitoring(bFilter),
      ]);

      if (isMountedRef.current) {
        setBranches(bRes);
        setDepartments(dRes);
        setCounters(cRes);
        setLastUpdated(new Date());
      }
    } catch (err) {
      console.error('Failed to load live operations data:', err);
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
    void loadData();

    if (!supabase) return;

    // Coalesce realtime bursts (sync batches, 5-second heartbeats) into a single,
    // non-overlapping refresh. Heartbeat telemetry only refreshes branch cards.
    let dataTimer: ReturnType<typeof setTimeout> | undefined;
    let cardsTimer: ReturnType<typeof setTimeout> | undefined;
    let dataInFlight = false;
    let dataRerun = false;
    const runData = async () => {
      if (dataInFlight) {
        dataRerun = true;
        return;
      }
      dataInFlight = true;
      try {
        await loadData(true);
      } finally {
        dataInFlight = false;
        if (dataRerun && isMountedRef.current) {
          dataRerun = false;
          void runData();
        }
      }
    };
    const scheduleData = () => {
      if (dataTimer) return;
      dataTimer = setTimeout(() => {
        dataTimer = undefined;
        void runData();
      }, 750);
    };
    const scheduleCards = () => {
      if (cardsTimer) return;
      cardsTimer = setTimeout(async () => {
        cardsTimer = undefined;
        try {
          const cards = await loadBranchMonitoringCards();
          if (isMountedRef.current) setBranches(cards);
        } catch (err) {
          console.warn('Branch connectivity refresh failed:', err);
        }
      }, 750);
    };

    const channel = supabase
      .channel('live-operations-realtime')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'branch_current_counters' }, scheduleData)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'branch_current_tickets' }, scheduleData)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'branch_departments' }, scheduleData)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'branch_installation_telemetry' }, scheduleCards)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'branch_daily_summaries' }, scheduleData)
      .subscribe((status) => {
        if (isMountedRef.current) {
          setRealtimeActive(status === 'SUBSCRIBED');
        }
      });

    const interval = setInterval(() => {
      void runData();
    }, 15000);

    return () => {
      isMountedRef.current = false;
      if (dataTimer) clearTimeout(dataTimer);
      if (cardsTimer) clearTimeout(cardsTimer);
      clearInterval(interval);
      if (supabase) void supabase.removeChannel(channel);
    };
  }, [selectedBranchId, selectedDate]);

  // Filtered branches for view
  const visibleBranches = selectedBranchId === 'all'
    ? branches
    : branches.filter((b) => b.branch_id === selectedBranchId);

  // Aggregate KPI metrics across visible branches
  const totalActiveTickets = visibleBranches.reduce((sum, b) => sum + Number(b.active_tickets), 0);
  const totalWaitingTickets = visibleBranches.reduce((sum, b) => sum + Number(b.waiting_tickets), 0);
  const totalServingTickets = visibleBranches.reduce((sum, b) => sum + Number(b.serving_tickets), 0);
  const totalActiveCounters = visibleBranches.reduce((sum, b) => sum + Number(b.active_counters), 0);

  return (
    <div className="module-container">
      {/* Realtime Navigation & Branch Filter Toolbar */}
      <div className="toolbar-card">
        <div className="toolbar-left">
          {/* Branch Filter */}
          <div className="filter-select-wrap">
            <Building2 size={14} className="filter-icon" />
            <select
              value={selectedBranchId}
              onChange={(e) => setSelectedBranchId(e.target.value)}
              className="toolbar-select branch-select-large"
            >
              <option value="all">All Accessible Branches ({access.branches.length})</option>
              {access.branches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name} ({b.code})
                </option>
              ))}
            </select>
          </div>

          {/* Date Filter */}
          <div className="filter-select-wrap">
            <Clock3 size={14} className="filter-icon" />
            <input
              type="date"
              value={selectedDate}
              onChange={(e) => setSelectedDate(e.target.value)}
              className="toolbar-select"
              style={{ padding: '0 4px', color: '#d0deef' }}
            />
          </div>
        </div>

        <div className="toolbar-right">
          <div className={`realtime-indicator ${realtimeActive ? 'live' : 'connecting'}`}>
            <span className="status-dot" style={{ background: realtimeActive ? '#53d6a0' : '#e0ad65' }} />
            {realtimeActive ? 'REALTIME CONNECTED' : 'POLLING / RECONNECTING'}
          </div>

          <span style={{ fontSize: 10, color: '#7a8fa9', fontFamily: 'var(--mono)' }}>
            {lastUpdated.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
          </span>

          <button
            className="icon-button"
            title="Refresh live monitoring"
            onClick={() => void loadData()}
            disabled={refreshing}
          >
            <RefreshCw size={14} className={refreshing ? 'spin' : ''} />
          </button>
        </div>
      </div>

      {/* Aggregate Status StatCards */}
      <div className="metric-grid">
        <StatCard
          label="Active Counters Online"
          value={loading ? '…' : String(totalActiveCounters)}
          detail="Physical terminals logged in"
          icon={<Monitor size={18} />}
          tone="blue"
        />
        <StatCard
          label="Waiting Queue Depth"
          value={loading ? '…' : String(totalWaitingTickets)}
          detail="Citizens queued for service"
          icon={<Users size={18} />}
          tone="amber"
        />
        <StatCard
          label="Currently Serving"
          value={loading ? '…' : String(totalServingTickets)}
          detail="Active counter interactions"
          icon={<Activity size={18} />}
          tone="violet"
        />
        <StatCard
          label="Total Active In-Flight"
          value={loading ? '…' : String(totalActiveTickets)}
          detail="Waiting, called & serving"
          icon={<CheckCircle2 size={18} />}
          tone="green"
        />
      </div>

      {/* Operational Module Tabs */}
      <div className="module-tabs-header">
        <button
          className={`tab-btn ${activeTab === 'branches' ? 'active' : ''}`}
          onClick={() => setActiveTab('branches')}
        >
          <Building2 size={14} /> Branch Overview ({visibleBranches.length})
        </button>
        <button
          className={`tab-btn ${activeTab === 'departments' ? 'active' : ''}`}
          onClick={() => setActiveTab('departments')}
        >
          <Layers size={14} /> Department Queues ({departments.length})
        </button>
        <button
          className={`tab-btn ${activeTab === 'counters' ? 'active' : ''}`}
          onClick={() => setActiveTab('counters')}
        >
          <Monitor size={14} /> Counter Terminals ({counters.length})
        </button>
      </div>

      {/* ====================================================================
          TAB 1: LIVE BRANCH MONITORING
          ==================================================================== */}
      {activeTab === 'branches' && (
        <section className="panel directory-panel">
          <div className="panel-heading">
            <div>
              <h2>Live Regional Branch Ingestion & Connectivity</h2>
              <p>Hardware telemetry, synchronization backlogs, and real-time operational status</p>
            </div>
            <span className="record-count">{visibleBranches.length} BRANCHES MONITORED</span>
          </div>

          {loading ? (
            <div style={{ padding: 30, textAlign: 'center', color: '#7a8fa9' }}>
              Querying branch operational projections…
            </div>
          ) : visibleBranches.length === 0 ? (
            <EmptyState
              icon={<Building2 size={32} />}
              title="No Branches Available"
              text="No branches found matching your assigned scope."
            />
          ) : (
            <div style={{ padding: 18 }} className="branch-cards-grid">
              {visibleBranches.map((b) => (
                <div
                  key={b.branch_id}
                  className={`branch-monitor-card ${b.is_connected ? 'connected' : 'offline'}`}
                  onClick={() => setSelectedBranchForModal(b)}
                >
                  <div className="card-header-row">
                    <div className="card-title-group">
                      <h3>{b.branch_name}</h3>
                      <p>
                        Code: {b.branch_code} · {b.timezone}
                      </p>
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 4 }}>
                      <Badge variant={serverStatusLabel(b.is_connected).variant}>
                        {serverStatusLabel(b.is_connected).text}
                      </Badge>
                      <Badge variant={dispenserStatusLabel(b.dispenser_state, b.active_dispensers).variant} size="sm">
                        {dispenserStatusLabel(b.dispenser_state, b.active_dispensers).text}
                      </Badge>
                    </div>
                  </div>

                  <div className="card-kpi-row">
                    <div className="card-kpi-item">
                      <strong>{b.active_tickets}</strong>
                      <span>Active</span>
                    </div>
                    <div className="card-kpi-item">
                      <strong style={{ color: '#e0ad65' }}>{b.waiting_tickets}</strong>
                      <span>Waiting</span>
                    </div>
                    <div className="card-kpi-item">
                      <strong style={{ color: '#82b9fa' }}>{b.serving_tickets}</strong>
                      <span>Serving</span>
                    </div>
                    <div className="card-kpi-item">
                      <strong style={{ color: '#53d6a0' }}>{b.completed_today}</strong>
                      <span>Today</span>
                    </div>
                  </div>

                  <div className="card-telemetry-row">
                    <div className="telemetry-item">
                      <span>Server Node:</span>
                      <strong style={{ color: '#ceddf0', fontFamily: 'var(--mono)' }}>
                        {b.installation_display_name || b.installation_code || 'No installation linked'}
                      </strong>
                    </div>
                    <div className="telemetry-item">
                      <span>Last Heartbeat:</span>
                      <strong style={{ color: '#d0deef', fontFamily: 'var(--mono)' }}>
                        {b.last_heartbeat_at
                          ? new Date(b.last_heartbeat_at).toLocaleString([], {
                              month: 'short',
                              day: 'numeric',
                              hour: '2-digit',
                              minute: '2-digit',
                              second: '2-digit',
                            })
                          : 'Awaiting sync'}
                      </strong>
                    </div>
                    <div className="telemetry-item">
                      <span>Last Ingested Sync:</span>
                      <strong style={{ color: b.is_connected ? '#53d6a0' : '#d0deef', fontFamily: 'var(--mono)' }}>
                        {b.last_ingested_at
                          ? new Date(b.last_ingested_at).toLocaleString([], {
                              month: 'short',
                              day: 'numeric',
                              hour: '2-digit',
                              minute: '2-digit',
                              second: '2-digit',
                            })
                          : 'Awaiting sync'}
                      </strong>
                    </div>
                    <div className="telemetry-item">
                      <span>Server Status:</span>
                      <span style={{ color: b.is_connected ? '#53d6a0' : '#e57373', fontWeight: 600 }}>
                        {b.is_connected
                          ? 'Online (Heartbeat fresh)'
                          : b.last_heartbeat_at
                          ? 'Offline (No heartbeat in 45 s)'
                          : 'Awaiting initial heartbeat'}
                      </span>
                    </div>
                    <div className="telemetry-item">
                      <span>Dispenser:</span>
                      <span style={{ color: b.dispenser_state === 'active' ? '#53d6a0' : b.dispenser_state === 'inactive' ? '#e0ad65' : '#9fb3c8', fontWeight: 600 }}>
                        {dispenserStatusLabel(b.dispenser_state, b.active_dispensers).detail}
                      </span>
                    </div>
                    <div className="telemetry-item">
                      <span>Hardware Counters:</span>
                      <span>
                        {b.active_counters} online / {b.total_counters} registered
                      </span>
                    </div>
                  </div>

                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      marginTop: 4,
                      paddingTop: 8,
                      borderTop: '1px solid rgba(155, 177, 213, .08)',
                      fontSize: 10,
                      color: '#82b9fa',
                      fontWeight: 700,
                    }}
                  >
                    <span>View Server Telemetry &amp; Details</span>
                    <ArrowUpRight size={13} />
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="panel-footnote">
            <Radio size={14} />
            Data reflects actual synchronized transactions from branch outboxes. Click any branch to view full installation telemetry.
          </div>
        </section>
      )}

      {/* ====================================================================
          TAB 2: DEPARTMENT MONITORING
          ==================================================================== */}
      {activeTab === 'departments' && (
        <section className="panel directory-panel">
          <div className="panel-heading">
            <div>
              <h2>Department Categories &amp; Queue Depths</h2>
              <p>Operational wait times, active counters, and customer load by service category</p>
            </div>
            <span className="record-count">{departments.length} DEPARTMENTS ACTIVE</span>
          </div>

          {loading ? (
            <div style={{ padding: 30, textAlign: 'center', color: '#7a8fa9' }}>
              Loading department telemetry…
            </div>
          ) : departments.length === 0 ? (
            <EmptyState
              icon={<Layers size={32} />}
              title="No Departments Streaming"
              text="Department categories populate as tickets and counter assignments are ingested from local branches."
            />
          ) : (
            <div style={{ padding: 18 }} className="dept-cards-grid">
              {departments.map((d) => (
                <div key={`${d.branch_id}-${d.department_id}`} className="dept-monitor-card">
                  <div className="dept-badge-header">
                    <div>
                      <h3 style={{ margin: 0, fontSize: 14, color: 'var(--navy-900)' }}>{d.department_name}</h3>
                      <span style={{ color: 'var(--text-muted)', fontSize: 10, fontFamily: 'var(--mono)' }}>
                        Branch: {d.branch_name}
                      </span>
                    </div>
                    <span className="code-pill">PREFIX: {d.department_prefix}</span>
                  </div>

                  <div className="card-kpi-row">
                    <div className="card-kpi-item">
                      <strong style={{ color: 'var(--amber-text)' }}>{d.waiting_tickets}</strong>
                      <span>Waiting</span>
                    </div>
                    <div className="card-kpi-item">
                      <strong style={{ color: 'var(--accent-primary)' }}>{d.serving_tickets}</strong>
                      <span>Serving</span>
                    </div>
                    <div className="card-kpi-item">
                      <strong style={{ color: 'var(--green-text)' }}>{d.completed_tickets}</strong>
                      <span>Completed</span>
                    </div>
                    <div className="card-kpi-item">
                      <strong style={{ color: 'var(--navy-800)' }}>{d.active_counters}</strong>
                      <span>Counters</span>
                    </div>
                  </div>

                  <div style={{ background: 'var(--bg-subtle)', border: '1px solid var(--border-light)', padding: '10px 12px', borderRadius: 8, fontSize: 11, display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <span style={{ color: 'var(--text-secondary)' }}>Currently Serving:</span>
                      {d.currently_serving_tickets && d.currently_serving_tickets.length > 0 ? (
                        <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                          {d.currently_serving_tickets.map((tNum) => (
                            <span key={tNum} className="serving-ticket-pill">
                              {tNum}
                            </span>
                          ))}
                        </div>
                      ) : (
                        <span style={{ color: '#687d99', fontStyle: 'italic' }}>None calling</span>
                      )}
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                      <span style={{ color: '#7588a4' }}>Average Wait Duration:</span>
                      <span style={{ color: '#d0deef', fontFamily: 'var(--mono)' }}>
                        {Number(d.avg_wait_seconds) > 0 ? `${Number(d.avg_wait_seconds).toFixed(0)} seconds` : '—'}
                      </span>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="panel-footnote">
            <Layers size={14} />
            Categories and prefixes are synchronized from branch database configuration.
          </div>
        </section>
      )}

      {/* ====================================================================
          TAB 3: COUNTER MONITORING
          ==================================================================== */}
      {activeTab === 'counters' && (
        <section className="panel directory-panel">
          <div className="panel-heading">
            <div>
              <h2>Counter Hardware &amp; Operator Terminal Status</h2>
              <p>Physical service stations, operator logins, and current in-progress tickets</p>
            </div>
            <span className="record-count">{counters.length} COUNTERS REPORTING</span>
          </div>

          {loading ? (
            <div style={{ padding: 30, textAlign: 'center', color: '#7a8fa9' }}>
              Polling counter status stream…
            </div>
          ) : counters.length === 0 ? (
            <EmptyState
              icon={<Monitor size={32} />}
              title="No Counters Available"
              text="Physical counters appear here as soon as operators sign in or heartbeats are sent from branch desks."
            />
          ) : (
            <div style={{ padding: 18 }} className="counter-cards-grid">
              {counters.map((c) => (
                <div
                  key={`${c.branch_id}-${c.counter_id}`}
                  className={`counter-monitor-card ${c.status}`}
                  onClick={() => setSelectedCounterForModal(c)}
                >
                  <div className="counter-hero">
                    <span className="counter-number-badge">#{c.counter_number}</span>
                    <Badge
                      variant={
                        c.status === 'serving'
                          ? 'blue'
                          : c.status === 'online'
                          ? 'green'
                          : c.status === 'paused'
                          ? 'amber'
                          : 'gray'
                      }
                    >
                      {c.status.toUpperCase()}
                    </Badge>
                  </div>

                  <div>
                    <h4 style={{ margin: '0 0 2px', fontSize: 13, color: 'var(--navy-900)' }}>{c.counter_name}</h4>
                    <span style={{ color: 'var(--text-muted)', fontSize: 10, fontFamily: 'var(--mono)' }}>
                      Branch: {c.branch_name}
                    </span>
                  </div>

                  <div
                    style={{
                      background: 'var(--bg-subtle)',
                      border: '1px solid var(--border-light)',
                      borderRadius: 7,
                      padding: '8px 10px',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 4,
                      fontSize: 10,
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                      <span style={{ color: 'var(--text-muted)' }}>Assigned Dept:</span>
                      <strong style={{ color: 'var(--navy-900)' }}>{c.department_name || 'Unassigned'}</strong>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                      <span style={{ color: 'var(--text-muted)' }}>Operator:</span>
                      <strong style={{ color: 'var(--accent-primary)' }}>{c.operator_username || 'None'}</strong>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                      <span style={{ color: 'var(--text-muted)' }}>Current Ticket:</span>
                      <strong style={{ color: c.current_ticket_number ? 'var(--green-text)' : 'var(--text-muted)', fontFamily: 'var(--mono)' }}>
                        {c.current_ticket_number || 'Idle'}
                      </strong>
                    </div>
                  </div>

                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 9, color: '#7a8fa9' }}>
                    <span>
                      {c.is_online ? '● Heartbeat fresh' : `Inactive (${Math.floor(c.offline_duration_seconds / 60)}m ago)`}
                    </span>
                    <span style={{ color: '#82b9fa', fontWeight: 700, display: 'flex', alignItems: 'center', gap: 3 }}>
                      History <ArrowUpRight size={11} />
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="panel-footnote">
            <Monitor size={14} />
            Hardware counters update dynamically on branch desk calling transitions. Click any card to inspect status history.
          </div>
        </section>
      )}

      {/* Branch Detail Modal Dialog */}
      {selectedBranchForModal && (
        <BranchDetailModal
          branch={selectedBranchForModal}
          onClose={() => setSelectedBranchForModal(null)}
        />
      )}

      {/* Counter Detail Modal Dialog */}
      {selectedCounterForModal && (
        <CounterDetailModal
          counter={selectedCounterForModal}
          onClose={() => setSelectedCounterForModal(null)}
        />
      )}
    </div>
  );
}
