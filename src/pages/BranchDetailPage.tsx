import { useEffect, useState, useMemo, useCallback } from 'react';
import {
  Building2,
  Activity,
  Users,
  History,
  Radio,
  Wifi,
  WifiOff,
  ArrowLeft,
  CheckCircle2,
  AlertCircle,
  Filter,
  Plus,
  Key,
  RefreshCw,
  Star,
  MessageSquare,
  Cpu,
  Layers,
  RotateCw,
  Copy,
  Check,
  QrCode,
  Monitor,
  X,
} from 'lucide-react';
import type {
  Branch,
  BranchMonitoringCard,
  DepartmentMonitoring,
  CounterMonitoring,
  TicketCentralRecord,
  TicketAuditEvent,
  AuditLog,
  BranchInstallation,
  BranchActivationCode,
  FeedbackSummaryPayload,
  PortalRole,
} from '../lib/types';
import {
  loadBranchMonitoringCards,
  loadDepartmentMonitoring,
  loadCounterMonitoring,
  loadTicketCentralRegistry,
  loadRecentOperationalEvents,
  loadRecentAuditLogs,
  loadBranchInstallations,
  loadFeedbackSummary,
  loadBranchActivationCodes,
  adminToggleBranchQrTracking,
  adminGenerateBranchActivationCode,
  adminRevokeBranchActivationCode,
  adminRegisterBranchInstallation,
  adminRotateInstallationKey,
  adminRevokeBranchInstallation,
  adminReactivateBranchInstallation,
} from '../lib/data';
import { canManageBranches } from '../lib/permissions';
import { Badge } from '../components/common/Badge';
import { StatCard } from '../components/common/StatCard';
import { EmptyState } from '../components/common/EmptyState';
import { SearchInput } from '../components/common/SearchInput';
import { TicketDetailModal } from '../components/modals/TicketDetailModal';

export type BranchDetailTab = 'overview' | 'live' | 'staff' | 'tickets' | 'connection';

interface BranchDetailPageProps {
  branch: Branch;
  roles: PortalRole[];
  hasGlobalAccess: boolean;
  onBack: () => void;
  onEditBranch: (branch: Branch) => void;
}

export function BranchDetailPage({
  branch: initialBranch,
  roles,
  hasGlobalAccess: _hasGlobalAccess,
  onBack,
  onEditBranch,
}: BranchDetailPageProps) {
  const canManage = canManageBranches(roles);
  const [branch, setBranch] = useState<Branch>(initialBranch);
  const [activeTab, setActiveTab] = useState<BranchDetailTab>('overview');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [actionError, setActionError] = useState('');
  const [actionSuccess, setActionSuccess] = useState('');

  // Tab Data States
  const [telemetry, setTelemetry] = useState<BranchMonitoringCard | null>(null);
  const [departments, setDepartments] = useState<DepartmentMonitoring[]>([]);
  const [counters, setCounters] = useState<CounterMonitoring[]>([]);
  const [tickets, setTickets] = useState<TicketCentralRecord[]>([]);
  const [operationalEvents, setOperationalEvents] = useState<TicketAuditEvent[]>([]);
  const [auditEvents, setAuditEvents] = useState<AuditLog[]>([]);
  const [installations, setInstallations] = useState<BranchInstallation[]>([]);
  const [activationCodes, setActivationCodes] = useState<BranchActivationCode[]>([]);
  const [feedbackSummary, setFeedbackSummary] = useState<FeedbackSummaryPayload | null>(null);

  // Filters & Search
  const [ticketSearch, setTicketSearch] = useState('');
  const [ticketStatusFilter, setTicketStatusFilter] = useState<string>('all');
  const [ticketDeptFilter, setTicketDeptFilter] = useState<string>('all');
  const [staffActivityFilter, setStaffActivityFilter] = useState<string>('all');

  // Modals & Action Dialogs
  const [selectedTicket, setSelectedTicket] = useState<TicketCentralRecord | null>(null);
  const [registerInstModal, setRegisterInstModal] = useState(false);
  const [instCodeInput, setInstCodeInput] = useState('');
  const [instNameInput, setInstNameInput] = useState('');
  const [instKeyInput, setInstKeyInput] = useState('');
  const [generateCodeModal, setGenerateCodeModal] = useState(false);
  const [codeExpiresHours, setCodeExpiresHours] = useState(24);
  const [generatedCodeResult, setGeneratedCodeResult] = useState<{
    code_id: string;
    raw_code: string;
    code_prefix: string;
    expires_at: string;
  } | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);
  const [revokeInstModal, setRevokeInstModal] = useState<BranchInstallation | null>(null);
  const [revokeReason, setRevokeReason] = useState('');
  const [rotateKeyModal, setRotateKeyModal] = useState<BranchInstallation | null>(null);
  const [newKeyInput, setNewKeyInput] = useState('');

  const loadData = useCallback(async (silent = false) => {
    if (!silent) setRefreshing(true);
    setActionError('');
    try {
      const [
        cardsRes,
        deptsRes,
        countersRes,
        ticketsRes,
        opEventsRes,
        auditLogsRes,
        instRes,
        actCodesRes,
        feedbackRes,
      ] = await Promise.allSettled([
        loadBranchMonitoringCards(),
        loadDepartmentMonitoring(branch.id),
        loadCounterMonitoring(branch.id),
        loadTicketCentralRegistry({ branchId: branch.id, limit: 100 }),
        loadRecentOperationalEvents({ branchId: branch.id, limit: 100 }),
        loadRecentAuditLogs({ branchId: branch.id, limit: 100 }),
        loadBranchInstallations(branch.id),
        loadBranchActivationCodes(branch.id),
        loadFeedbackSummary({ branchId: branch.id }),
      ]);

      if (cardsRes.status === 'fulfilled') {
        const found = cardsRes.value.find((c) => c.branch_id === branch.id);
        if (found) setTelemetry(found);
      }
      if (deptsRes.status === 'fulfilled') setDepartments(deptsRes.value);
      if (countersRes.status === 'fulfilled') setCounters(countersRes.value);
      if (ticketsRes.status === 'fulfilled') setTickets(ticketsRes.value.records);
      if (opEventsRes.status === 'fulfilled') setOperationalEvents(opEventsRes.value);
      if (auditLogsRes.status === 'fulfilled') setAuditEvents(auditLogsRes.value);
      if (instRes.status === 'fulfilled') setInstallations(instRes.value);
      if (actCodesRes.status === 'fulfilled') setActivationCodes(actCodesRes.value);
      if (feedbackRes.status === 'fulfilled') setFeedbackSummary(feedbackRes.value);
    } catch (err) {
      console.error('Failed to load branch details:', err);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [branch.id]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  // Handle QR Tracking Toggle
  async function handleToggleQrTracking() {
    const nextState = !Boolean(branch.qr_tracking_enabled);
    setActionError('');
    setActionSuccess('');
    try {
      const updated = await adminToggleBranchQrTracking(branch.id, nextState);
      setBranch(updated);
      setActionSuccess(`Public QR queue tracking ${nextState ? 'enabled' : 'disabled'} for this branch.`);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to update QR tracking configuration.');
    }
  }

  // Handle Generate Activation Code
  async function handleGenerateActivationCode() {
    setActionError('');
    try {
      const result = await adminGenerateBranchActivationCode(branch.id, codeExpiresHours);
      setGeneratedCodeResult(result);
      void loadData(true);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to generate activation code.');
    }
  }

  // Handle Revoke Activation Code
  async function handleRevokeActivationCode(codeId: string) {
    setActionError('');
    try {
      await adminRevokeBranchActivationCode(codeId, 'Revoked from Branch Detail');
      setActionSuccess('Activation code revoked.');
      void loadData(true);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to revoke activation code.');
    }
  }

  // Handle Register Installation
  async function handleRegisterInstallation() {
    if (!instCodeInput.trim() || !instNameInput.trim() || instKeyInput.trim().length < 32) {
      setActionError('Code, name, and an API key with at least 32 characters are required.');
      return;
    }
    setActionError('');
    try {
      await adminRegisterBranchInstallation(
        branch.id,
        instCodeInput.trim(),
        instNameInput.trim(),
        instKeyInput.trim()
      );
      setRegisterInstModal(false);
      setInstCodeInput('');
      setInstNameInput('');
      setInstKeyInput('');
      setActionSuccess('Branch server installation registered successfully.');
      void loadData(true);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to register installation.');
    }
  }

  // Handle Revoke Installation
  async function handleRevokeInstallation() {
    if (!revokeInstModal) return;
    setActionError('');
    try {
      await adminRevokeBranchInstallation(revokeInstModal.id, revokeReason.trim() || 'Revoked by admin');
      setRevokeInstModal(null);
      setRevokeReason('');
      setActionSuccess(`Installation ${revokeInstModal.installation_code} revoked.`);
      void loadData(true);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to revoke installation.');
    }
  }

  // Handle Rotate Key
  async function handleRotateKey() {
    if (!rotateKeyModal || newKeyInput.trim().length < 32) {
      setActionError('New key must be at least 32 characters.');
      return;
    }
    setActionError('');
    try {
      await adminRotateInstallationKey(rotateKeyModal.id, newKeyInput.trim());
      setRotateKeyModal(null);
      setNewKeyInput('');
      setActionSuccess(`Credentials rotated for ${rotateKeyModal.installation_code}.`);
      void loadData(true);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to rotate key.');
    }
  }

  // Filtered Tickets
  const filteredTickets = useMemo(() => {
    return tickets.filter((t) => {
      const matchSearch =
        ticketSearch === '' ||
        t.ticket_number.toLowerCase().includes(ticketSearch.toLowerCase()) ||
        t.department_name.toLowerCase().includes(ticketSearch.toLowerCase());
      const matchStatus = ticketStatusFilter === 'all' || t.status === ticketStatusFilter;
      const matchDept = ticketDeptFilter === 'all' || t.department_id === ticketDeptFilter;
      return matchSearch && matchStatus && matchDept;
    });
  }, [tickets, ticketSearch, ticketStatusFilter, ticketDeptFilter]);

  // Filtered Staff Activities
  const filteredStaffActivities = useMemo(() => {
    const combined: Array<{
      id: string;
      source: 'operational' | 'audit';
      type: string;
      actor: string;
      timestamp: string;
      details: string;
      outcome: 'success' | 'failure';
    }> = [];

    operationalEvents.forEach((ev) => {
      const actorName = (ev.actor as any)?.operator_name || (ev.actor as any)?.username || 'Staff Operator';
      combined.push({
        id: ev.event_id,
        source: 'operational',
        type: ev.event_type,
        actor: actorName,
        timestamp: ev.occurred_at,
        details: JSON.stringify(ev.payload || {}),
        outcome: 'success',
      });
    });

    auditEvents.forEach((lg) => {
      combined.push({
        id: lg.id,
        source: 'audit',
        type: lg.action,
        actor: lg.actor_type === 'user' ? 'Head Office Admin' : lg.actor_type,
        timestamp: lg.created_at,
        details: JSON.stringify(lg.metadata || {}),
        outcome: lg.outcome === 'denied' || lg.outcome === 'failure' ? 'failure' : 'success',
      });
    });

    combined.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());

    if (staffActivityFilter === 'all') return combined;
    if (staffActivityFilter === 'logins') {
      return combined.filter((c) => c.type.includes('login') || c.type.includes('logout'));
    }
    if (staffActivityFilter === 'counters') {
      return combined.filter((c) => c.type.startsWith('counter.') || c.type.startsWith('operator.'));
    }
    if (staffActivityFilter === 'admin') {
      return combined.filter((c) => c.source === 'audit' || c.type.includes('branch') || c.type.includes('reset'));
    }
    return combined;
  }, [operationalEvents, auditEvents, staffActivityFilter]);

  const isConnected = Boolean(telemetry?.is_connected);

  return (
    <div className="module-container branch-detail-page">
      {/* Top Breadcrumb & Header Bar */}
      <div className="branch-detail-header-card">
        <div className="branch-header-left">
          <button className="button button-secondary back-button" onClick={onBack}>
            <ArrowLeft size={15} /> Back to Directory
          </button>
          <div className="branch-title-wrap">
            <div className="branch-avatar">
              <Building2 size={24} />
            </div>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <h2>{branch.name}</h2>
                <Badge variant={branch.status === 'active' ? 'green' : branch.status === 'maintenance' ? 'amber' : 'red'}>
                  {branch.status.toUpperCase()}
                </Badge>
                <Badge variant={branch.qr_tracking_enabled !== false ? 'green' : 'red'}>
                  {branch.qr_tracking_enabled !== false ? 'PUBLIC QR ACTIVE' : 'PUBLIC QR DISABLED'}
                </Badge>
              </div>
              <p className="branch-meta-subtitle">
                Code: <strong>{branch.code}</strong> <i>·</i> Timezone: {branch.timezone} <i>·</i> UUID: <span className="mono">{branch.id}</span>
              </p>
            </div>
          </div>
        </div>

        <div className="branch-header-actions">
          <button className="button button-secondary" onClick={() => onEditBranch(branch)} disabled={!canManage}>
            Edit Branch
          </button>
          <button
            className={`button ${branch.qr_tracking_enabled !== false ? 'button-secondary' : 'button-primary'}`}
            onClick={handleToggleQrTracking}
            disabled={!canManage}
            title="Toggle public QR online queue tracking for this branch"
          >
            <QrCode size={14} />
            {branch.qr_tracking_enabled !== false ? 'Disable Public QR' : 'Enable Public QR'}
          </button>
          <button className="icon-button" onClick={() => void loadData()} disabled={refreshing} title="Refresh branch data">
            <RefreshCw size={15} className={refreshing ? 'spin' : ''} />
          </button>
        </div>
      </div>

      {/* Notifications */}
      {actionError && (
        <div className="inline-error" style={{ marginBottom: 12 }}>
          <AlertCircle size={15} /> {actionError}
        </div>
      )}
      {actionSuccess && (
        <div className="inline-success" style={{ marginBottom: 12 }}>
          <CheckCircle2 size={15} /> {actionSuccess}
        </div>
      )}

      {/* Primary 5 Tabs */}
      <div className="branch-tabs-bar">
        <button
          className={`branch-tab-btn ${activeTab === 'overview' ? 'active' : ''}`}
          onClick={() => setActiveTab('overview')}
        >
          <Building2 size={16} />
          <span>1. Overview</span>
        </button>
        <button
          className={`branch-tab-btn ${activeTab === 'live' ? 'active' : ''}`}
          onClick={() => setActiveTab('live')}
        >
          <Activity size={16} />
          <span>2. Live Operations</span>
          {telemetry?.active_tickets ? <span className="tab-pill">{telemetry.active_tickets}</span> : null}
        </button>
        <button
          className={`branch-tab-btn ${activeTab === 'staff' ? 'active' : ''}`}
          onClick={() => setActiveTab('staff')}
        >
          <Users size={16} />
          <span>3. Staff Activity</span>
        </button>
        <button
          className={`branch-tab-btn ${activeTab === 'tickets' ? 'active' : ''}`}
          onClick={() => setActiveTab('tickets')}
        >
          <History size={16} />
          <span>4. Ticket History</span>
        </button>
        <button
          className={`branch-tab-btn ${activeTab === 'connection' ? 'active' : ''}`}
          onClick={() => setActiveTab('connection')}
        >
          <Radio size={16} />
          <span>5. Connection Status</span>
          <span className={`status-indicator-dot ${isConnected ? 'online' : 'offline'}`} />
        </button>
      </div>

      {/* TAB CONTENT PANELS */}
      {loading ? (
        <div className="loading-panel">
          <RefreshCw size={20} className="spin" /> Loading branch telemetry and operational records…
        </div>
      ) : (
        <div className="branch-tab-body">
          {/* =========================================================================
              TAB 1: OVERVIEW
              ========================================================================= */}
          {activeTab === 'overview' && (
            <div className="tab-pane-content">
              {/* Connectivity & Health Banner */}
              <div className={`sync-health-banner ${isConnected ? 'healthy' : 'disconnected'}`}>
                <div className="health-banner-icon">
                  {isConnected ? <Wifi size={24} /> : <WifiOff size={24} />}
                </div>
                <div className="health-banner-text">
                  <h3>{isConnected ? 'Branch Online & Synchronized' : 'Branch Offline / Cloud Sync Awaiting Reconnection'}</h3>
                  <p>
                    {isConnected
                      ? `Active heartbeat received from branch server. Ingestion channel operating normally.`
                      : `The branch local QMS system is operating independently on its local PostgreSQL database. Cloud queue state will synchronize automatically upon reconnect.`}
                  </p>
                  <div className="health-metadata-row">
                    <span>
                      Last Heartbeat:{' '}
                      <strong>
                        {telemetry?.last_heartbeat_at
                          ? new Date(telemetry.last_heartbeat_at).toLocaleTimeString('en-PK', { timeZone: 'Asia/Karachi' })
                          : 'Never recorded'}
                      </strong>
                    </span>
                    <span>
                      Last Cloud Ingestion:{' '}
                      <strong>
                        {telemetry?.last_ingested_at
                          ? new Date(telemetry.last_ingested_at).toLocaleTimeString('en-PK', { timeZone: 'Asia/Karachi' })
                          : 'Awaiting first event'}
                      </strong>
                    </span>
                    <span>
                      Device IP: <strong className="mono">{telemetry?.last_ip_address || 'Unregistered'}</strong>
                    </span>
                  </div>
                </div>
                <Badge variant={isConnected ? 'green' : 'red'}>
                  {isConnected ? 'CONNECTED' : 'DISCONNECTED'}
                </Badge>
              </div>

              {/* Real-time KPIs */}
              <div className="metric-grid">
                <StatCard
                  label="Active In-Flight Tickets"
                  value={telemetry ? String(telemetry.active_tickets) : '0'}
                  detail={telemetry ? `${telemetry.waiting_tickets} waiting · ${telemetry.serving_tickets} serving` : '0 waiting'}
                  icon={<Activity size={18} />}
                  tone="amber"
                />
                <StatCard
                  label="Physical Counters Online"
                  value={telemetry ? String(telemetry.active_counters) : '0'}
                  detail={counters.length > 0 ? `${counters.filter((c) => c.is_online).length} of ${counters.length} online` : 'No hardware'}
                  icon={<Monitor size={18} />}
                  tone="blue"
                />
                <StatCard
                  label="Completed Today"
                  value={telemetry ? String(telemetry.completed_today) : '0'}
                  detail="Aggregated from ingested journal"
                  icon={<CheckCircle2 size={18} />}
                  tone="green"
                />
                <StatCard
                  label="Customer Satisfaction"
                  value={feedbackSummary ? `${feedbackSummary.csat_score}%` : '—'}
                  detail={feedbackSummary ? `${feedbackSummary.total_responses} citizen ratings` : 'No ratings yet'}
                  icon={<Star size={18} />}
                  tone="violet"
                />
              </div>

              {/* Departments Breakdown Table */}
              <section className="panel" style={{ marginTop: 16 }}>
                <div className="panel-heading">
                  <div>
                    <h2>Operational Departments</h2>
                    <p>Live workload distribution and queue state per service category</p>
                  </div>
                  <span className="record-count">{departments.length} DEPARTMENTS</span>
                </div>

                {departments.length === 0 ? (
                  <EmptyState
                    icon={<Layers size={24} />}
                    title="No departments synchronized"
                    text="The branch server has not synchronized department definitions yet."
                  />
                ) : (
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>DEPARTMENT NAME</th>
                          <th>CODE</th>
                          <th>PREFIX</th>
                          <th>WAITING TICKETS</th>
                          <th>SERVING TICKETS</th>
                          <th>COMPLETED TODAY</th>
                        </tr>
                      </thead>
                      <tbody>
                        {departments.map((dept) => (
                          <tr key={dept.department_id}>
                            <td>
                              <strong>{dept.department_name}</strong>
                            </td>
                            <td><span className="code-pill">{dept.department_code}</span></td>
                            <td><strong className="mono">{dept.department_prefix}</strong></td>
                            <td>
                              <Badge variant={dept.waiting_tickets > 0 ? 'amber' : 'gray'}>
                                {dept.waiting_tickets} waiting
                              </Badge>
                            </td>
                            <td>
                              <Badge variant={dept.serving_tickets > 0 ? 'blue' : 'gray'}>
                                {dept.serving_tickets} serving
                              </Badge>
                            </td>
                            <td>
                              <span className="mono">{dept.completed_tickets}</span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>

              {/* Customer Feedback Summary (Phase 06) */}
              <section className="panel" style={{ marginTop: 16 }}>
                <div className="panel-heading">
                  <div>
                    <h2>Citizen Service Feedback Summary</h2>
                    <p>Anonymous 5-star ratings and experience metrics submitted via QR receipts and kiosk</p>
                  </div>
                  <MessageSquare size={16} className="text-muted" />
                </div>

                {!feedbackSummary || feedbackSummary.total_responses === 0 ? (
                  <EmptyState
                    icon={<Star size={24} />}
                    title="No customer feedback recorded yet"
                    text="Citizens who scan their thermal receipt QR codes can submit anonymous 5-star ratings. Feedback will appear here once submitted."
                  />
                ) : (
                  <div className="feedback-summary-grid">
                    <div className="feedback-score-card">
                      <span className="feedback-score-number">{feedbackSummary.avg_rating.toFixed(1)}</span>
                      <div className="stars-row">
                        {[1, 2, 3, 4, 5].map((s) => (
                          <Star
                            key={s}
                            size={18}
                            fill={s <= Math.round(feedbackSummary.avg_rating) ? '#f59e0b' : 'none'}
                            color={s <= Math.round(feedbackSummary.avg_rating) ? '#f59e0b' : '#cbd5e1'}
                          />
                        ))}
                      </div>
                      <span className="feedback-total-label">Based on {feedbackSummary.total_responses} verified submissions</span>
                      <div className="csat-pill">CSAT: {feedbackSummary.csat_score}% Positive</div>
                    </div>

                    <div className="feedback-breakdown-card">
                      <h4>Rating Breakdown</h4>
                      {[
                        { rating: 5, count: feedbackSummary.rating_breakdown.stars_5 },
                        { rating: 4, count: feedbackSummary.rating_breakdown.stars_4 },
                        { rating: 3, count: feedbackSummary.rating_breakdown.stars_3 },
                        { rating: 2, count: feedbackSummary.rating_breakdown.stars_2 },
                        { rating: 1, count: feedbackSummary.rating_breakdown.stars_1 },
                      ].map(({ rating, count }) => {
                        const pct = feedbackSummary.total_responses > 0
                          ? Math.round((count / feedbackSummary.total_responses) * 100)
                          : 0;
                        return (
                          <div className="rating-bar-row" key={rating}>
                            <span className="rating-bar-label">{rating} ★</span>
                            <div className="rating-progress-bar">
                              <div className="rating-progress-fill" style={{ width: `${pct}%` }} />
                            </div>
                            <span className="rating-bar-count">{count} ({pct}%)</span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </section>
            </div>
          )}

          {/* =========================================================================
              TAB 2: LIVE OPERATIONS
              ========================================================================= */}
          {activeTab === 'live' && (
            <div className="tab-pane-content">
              {/* Counters Overview */}
              <section className="panel" style={{ marginBottom: 16 }}>
                <div className="panel-heading">
                  <div>
                    <h2>Physical Service Counters</h2>
                    <p>Current counter operational state, assigned operator, and active tickets</p>
                  </div>
                  <span className="record-count">{counters.length} COUNTERS</span>
                </div>

                {counters.length === 0 ? (
                  <EmptyState
                    icon={<Monitor size={24} />}
                    title="No counters registered"
                    text="Counter hardware registrations from this branch will appear here once connected."
                  />
                ) : (
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>COUNTER</th>
                          <th>DEPARTMENT</th>
                          <th>STATUS</th>
                          <th>ASSIGNED OPERATOR</th>
                          <th>CURRENT TICKET</th>
                          <th>LAST ACTIVITY</th>
                        </tr>
                      </thead>
                      <tbody>
                        {counters.map((cnt) => (
                          <tr key={cnt.counter_id}>
                            <td>
                              <strong>Counter #{cnt.counter_number} ({cnt.counter_name})</strong>
                            </td>
                            <td><span className="code-pill">{cnt.department_name}</span></td>
                            <td>
                              <Badge variant={cnt.is_online ? 'green' : 'gray'}>
                                {cnt.is_online ? 'ONLINE' : 'OFFLINE'}
                              </Badge>
                            </td>
                            <td>
                              {cnt.operator_username ? (
                                <span>{cnt.operator_username}</span>
                              ) : (
                                <span className="text-muted">No operator logged in</span>
                              )}
                            </td>
                            <td>
                              {cnt.current_ticket_number ? (
                                <strong className="code-pill active-ticket-pill">
                                  {cnt.current_ticket_number}
                                </strong>
                              ) : (
                                <span className="text-muted">Idle</span>
                              )}
                            </td>
                            <td>
                              <span className="tiny-text text-muted">
                                {cnt.last_seen_at ? new Date(cnt.last_seen_at).toLocaleTimeString() : '—'}
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>

              {/* Active Tickets Table */}
              <section className="panel">
                <div className="panel-heading">
                  <div>
                    <h2>Tickets In Queue</h2>
                    <p>Real-time queue state for waiting, called, and active citizens</p>
                  </div>
                  <span className="record-count">{filteredTickets.length} IN QUEUE</span>
                </div>

                {/* Status Filter Pills */}
                <div className="toolbar-card" style={{ border: 'none', padding: '8px 16px' }}>
                  <div className="toolbar-left">
                    <SearchInput
                      value={ticketSearch}
                      onChange={setTicketSearch}
                      placeholder="Search ticket number…"
                      className="filter-search"
                    />
                    <select
                      className="toolbar-select"
                      value={ticketStatusFilter}
                      onChange={(e) => setTicketStatusFilter(e.target.value)}
                    >
                      <option value="all">All Statuses</option>
                      <option value="waiting">Waiting Only</option>
                      <option value="called">Called Only</option>
                      <option value="serving">Serving Only</option>
                      <option value="completed">Completed Only</option>
                      <option value="skipped">Skipped / Held</option>
                    </select>

                    <select
                      className="toolbar-select"
                      value={ticketDeptFilter}
                      onChange={(e) => setTicketDeptFilter(e.target.value)}
                    >
                      <option value="all">All Departments</option>
                      {departments.map((d) => (
                        <option key={d.department_id} value={d.department_id}>
                          {d.department_name}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                {filteredTickets.length === 0 ? (
                  <EmptyState
                    icon={<Activity size={24} />}
                    title="No tickets match criteria"
                    text="No active tickets found for the selected filters."
                  />
                ) : (
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>TICKET #</th>
                          <th>DEPARTMENT</th>
                          <th>STATUS</th>
                          <th>PRIORITY</th>
                          <th>ISSUED AT</th>
                          <th>CALLED AT</th>
                          <th>ACTIONS</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredTickets.map((t) => (
                          <tr key={t.ticket_id}>
                            <td><strong className="mono">{t.ticket_number}</strong></td>
                            <td><span>{t.department_name}</span></td>
                            <td>
                              <Badge
                                variant={
                                  t.status === 'serving'
                                    ? 'blue'
                                    : t.status === 'waiting'
                                    ? 'amber'
                                    : t.status === 'completed'
                                    ? 'green'
                                    : 'gray'
                                }
                              >
                                {t.status.toUpperCase()}
                              </Badge>
                            </td>
                            <td>
                              <span className="tiny-text">{t.priority ? 'Priority' : 'Standard'}</span>
                            </td>
                            <td>
                              <span className="tiny-text">
                                {t.issued_at ? new Date(t.issued_at).toLocaleTimeString() : '—'}
                              </span>
                            </td>
                            <td>
                              <span className="tiny-text">
                                {t.called_at ? new Date(t.called_at).toLocaleTimeString() : '—'}
                              </span>
                            </td>
                            <td>
                              <button
                                className="button button-secondary small-btn"
                                onClick={() => setSelectedTicket(t)}
                              >
                                View Trail
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            </div>
          )}

          {/* =========================================================================
              TAB 3: STAFF ACTIVITY
              ========================================================================= */}
          {activeTab === 'staff' && (
            <div className="tab-pane-content">
              <section className="panel">
                <div className="panel-heading">
                  <div>
                    <h2>Staff &amp; Operator Activity Feed</h2>
                    <p>Chronological journal of administrator logins, counter sessions, and administrative actions</p>
                  </div>
                  <div className="filter-select-wrap">
                    <Filter size={14} className="filter-icon" />
                    <select
                      className="toolbar-select"
                      value={staffActivityFilter}
                      onChange={(e) => setStaffActivityFilter(e.target.value)}
                    >
                      <option value="all">All Events ({filteredStaffActivities.length})</option>
                      <option value="logins">Logins &amp; Logouts</option>
                      <option value="counters">Counter Operations</option>
                      <option value="admin">Administrative Changes</option>
                    </select>
                  </div>
                </div>

                {filteredStaffActivities.length === 0 ? (
                  <EmptyState
                    icon={<Users size={24} />}
                    title="No staff activity recorded yet"
                    text="When operators log in to counters or administrators perform operational adjustments at this branch, the events will be securely journaled here."
                  />
                ) : (
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>TIMESTAMP (PKT)</th>
                          <th>EVENT TYPE</th>
                          <th>ACTOR</th>
                          <th>SOURCE</th>
                          <th>DETAILS</th>
                          <th>OUTCOME</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredStaffActivities.slice(0, 50).map((act) => (
                          <tr key={act.id}>
                            <td>
                              <span className="mono tiny-text">
                                {new Date(act.timestamp).toLocaleString('en-PK', { timeZone: 'Asia/Karachi' })}
                              </span>
                            </td>
                            <td>
                              <span className="code-pill">{act.type}</span>
                            </td>
                            <td>
                              <strong>{act.actor}</strong>
                            </td>
                            <td>
                              <Badge variant={act.source === 'audit' ? 'violet' : 'blue'}>
                                {act.source === 'audit' ? 'HO AUDIT' : 'BRANCH JOURNAL'}
                              </Badge>
                            </td>
                            <td>
                              <span className="tiny-text truncate-cell" title={act.details}>
                                {act.details.slice(0, 60)}…
                              </span>
                            </td>
                            <td>
                              <Badge variant={act.outcome === 'success' ? 'green' : 'red'}>
                                {act.outcome.toUpperCase()}
                              </Badge>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            </div>
          )}

          {/* =========================================================================
              TAB 4: TICKET HISTORY
              ========================================================================= */}
          {activeTab === 'tickets' && (
            <div className="tab-pane-content">
              <section className="panel">
                <div className="panel-heading">
                  <div>
                    <h2>Central Ticket History</h2>
                    <p>Searchable lifecycle records: wait times, servicing times, transfers, and resolution</p>
                  </div>
                  <span className="record-count">{tickets.length} RECORDS</span>
                </div>

                <div className="toolbar-card" style={{ border: 'none', padding: '8px 16px' }}>
                  <div className="toolbar-left">
                    <SearchInput
                      value={ticketSearch}
                      onChange={setTicketSearch}
                      placeholder="Search by ticket number or department…"
                      className="filter-search"
                    />
                  </div>
                </div>

                {filteredTickets.length === 0 ? (
                  <EmptyState
                    icon={<History size={24} />}
                    title="No tickets found"
                    text="No historical ticket records match the search query."
                  />
                ) : (
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>TICKET #</th>
                          <th>DEPARTMENT</th>
                          <th>STATUS</th>
                          <th>ISSUED AT</th>
                          <th>CALLED AT</th>
                          <th>COMPLETED AT</th>
                          <th>WAIT DURATION</th>
                          <th>ACTIONS</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredTickets.map((t) => {
                          const waitSec =
                            t.issued_at && t.called_at
                              ? Math.round((new Date(t.called_at).getTime() - new Date(t.issued_at).getTime()) / 1000)
                              : null;
                          return (
                            <tr key={t.ticket_id}>
                              <td><strong className="mono">{t.ticket_number}</strong></td>
                              <td><span>{t.department_name}</span></td>
                              <td>
                                <Badge
                                  variant={
                                    t.status === 'completed'
                                      ? 'green'
                                      : t.status === 'serving'
                                      ? 'blue'
                                      : t.status === 'waiting'
                                      ? 'amber'
                                      : 'gray'
                                  }
                                >
                                  {t.status.toUpperCase()}
                                </Badge>
                              </td>
                              <td>
                                <span className="tiny-text">
                                  {t.issued_at ? new Date(t.issued_at).toLocaleTimeString() : '—'}
                                </span>
                              </td>
                              <td>
                                <span className="tiny-text">
                                  {t.called_at ? new Date(t.called_at).toLocaleTimeString() : '—'}
                                </span>
                              </td>
                              <td>
                                <span className="tiny-text">
                                  {t.completed_at ? new Date(t.completed_at).toLocaleTimeString() : '—'}
                                </span>
                              </td>
                              <td>
                                <span className="mono tiny-text">
                                  {waitSec !== null ? `${Math.floor(waitSec / 60)}m ${waitSec % 60}s` : '—'}
                                </span>
                              </td>
                              <td>
                                <button
                                  className="button button-secondary small-btn"
                                  onClick={() => setSelectedTicket(t)}
                                >
                                  Full Audit Trail
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            </div>
          )}

          {/* =========================================================================
              TAB 5: CONNECTION STATUS & ACTIVATION
              ========================================================================= */}
          {activeTab === 'connection' && (
            <div className="tab-pane-content">
              {/* Public QR Tracking Configuration Card */}
              <section className="panel" style={{ marginBottom: 16 }}>
                <div className="panel-heading">
                  <div>
                    <h2>Public QR Online Queue Tracking</h2>
                    <p>Centrally hosted queue tracking configuration for thermal slips</p>
                  </div>
                  <Badge variant={branch.qr_tracking_enabled !== false ? 'green' : 'red'}>
                    {branch.qr_tracking_enabled !== false ? 'TRACKING ENABLED' : 'TRACKING DISABLED'}
                  </Badge>
                </div>

                <div style={{ padding: '16px 20px', display: 'flex', flexDirection: 'column', gap: 12 }}>
                  <p style={{ fontSize: 13, color: 'var(--text-secondary)', margin: 0, lineHeight: 1.5 }}>
                    When enabled, citizens can scan the vector QR code on their printed thermal receipt using mobile data
                    to check their live queue status, estimated wait times, and submit anonymous feedback.
                  </p>
                  <div className="code-panel">
                    <div><strong>Tracking URL Format:</strong> https://YOUR-VERCEL-DOMAIN/track/OPAQUE_TOKEN</div>
                    <div><strong>Security Model:</strong> 144-bit cryptographic entropy · SHA-256 token hash storage · Zero PII exposed</div>
                  </div>
                  <div style={{ display: 'flex', gap: 10, marginTop: 4 }}>
                    <button
                      className={`button ${branch.qr_tracking_enabled !== false ? 'button-secondary' : 'button-primary'}`}
                      onClick={handleToggleQrTracking}
                      disabled={!canManage}
                    >
                      <QrCode size={14} />
                      {branch.qr_tracking_enabled !== false ? 'Disable Public Tracking for Branch' : 'Enable Public Tracking'}
                    </button>
                  </div>
                </div>
              </section>

              {/* One-Time Branch Activation Codes */}
              <section className="panel" style={{ marginBottom: 16 }}>
                <div className="panel-heading">
                  <div>
                    <h2>One-Time Branch Activation Codes</h2>
                    <p>Cryptographically generated setup credentials for connecting new branch servers</p>
                  </div>
                  {canManage && (
                    <button className="button button-primary" onClick={() => setGenerateCodeModal(true)}>
                      <Plus size={14} /> Generate Activation Code
                    </button>
                  )}
                </div>

                {activationCodes.length === 0 ? (
                  <EmptyState
                    icon={<Key size={24} />}
                    title="No activation codes generated"
                    text="Generate a one-time activation code to safely provision and link a new physical branch server."
                  />
                ) : (
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>CODE PREFIX</th>
                          <th>STATUS</th>
                          <th>CREATED AT</th>
                          <th>EXPIRES AT</th>
                          <th>USED AT</th>
                          <th>ACTIONS</th>
                        </tr>
                      </thead>
                      <tbody>
                        {activationCodes.map((ac) => (
                          <tr key={ac.id}>
                            <td><strong className="mono">{ac.code_prefix}••••••••</strong></td>
                            <td>
                              <Badge
                                variant={
                                  ac.status === 'pending'
                                    ? 'amber'
                                    : ac.status === 'used'
                                    ? 'green'
                                    : 'red'
                                }
                              >
                                {ac.status.toUpperCase()}
                              </Badge>
                            </td>
                            <td>
                              <span className="tiny-text">{new Date(ac.created_at).toLocaleDateString()}</span>
                            </td>
                            <td>
                              <span className="tiny-text">{new Date(ac.expires_at).toLocaleDateString()}</span>
                            </td>
                            <td>
                              <span className="tiny-text">
                                {ac.used_at ? new Date(ac.used_at).toLocaleDateString() : '—'}
                              </span>
                            </td>
                            <td>
                              {ac.status === 'pending' && canManage && (
                                <button
                                  className="button button-secondary small-btn"
                                  onClick={() => handleRevokeActivationCode(ac.id)}
                                >
                                  Revoke Code
                                </button>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>

              {/* Registered Branch Installations */}
              <section className="panel">
                <div className="panel-heading">
                  <div>
                    <h2>Registered QMS Installations &amp; Gateway Credentials</h2>
                    <p>Unique server credentials with Windows DPAPI isolation</p>
                  </div>
                  {canManage && (
                    <button className="button button-primary" onClick={() => setRegisterInstModal(true)}>
                      <Plus size={14} /> Register Installation
                    </button>
                  )}
                </div>

                {installations.length === 0 ? (
                  <EmptyState
                    icon={<Cpu size={24} />}
                    title="No branch installations registered"
                    text="Register an installation credential to authorize edge event ingestion from this physical branch."
                  />
                ) : (
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>CODE</th>
                          <th>DISPLAY NAME</th>
                          <th>STATUS</th>
                          <th>KEY PREFIX</th>
                          <th>LAST HEARTBEAT</th>
                          <th>LAST SYNC</th>
                          <th>ACTIONS</th>
                        </tr>
                      </thead>
                      <tbody>
                        {installations.map((inst) => (
                          <tr key={inst.id}>
                            <td><strong className="mono">{inst.installation_code}</strong></td>
                            <td><span>{inst.display_name}</span></td>
                            <td>
                              <Badge
                                variant={
                                  inst.status === 'active'
                                    ? 'green'
                                    : inst.status === 'suspended'
                                    ? 'amber'
                                    : 'red'
                                }
                              >
                                {inst.status.toUpperCase()}
                              </Badge>
                            </td>
                            <td><strong className="mono">{inst.api_key_prefix}…</strong></td>
                            <td>
                              <span className="tiny-text">
                                {inst.last_heartbeat_at ? new Date(inst.last_heartbeat_at).toLocaleTimeString() : 'Never'}
                              </span>
                            </td>
                            <td>
                              <span className="tiny-text">
                                {inst.last_ingested_at ? new Date(inst.last_ingested_at).toLocaleTimeString() : 'Never'}
                              </span>
                            </td>
                            <td>
                              <div style={{ display: 'flex', gap: 6 }}>
                                {canManage && inst.status === 'active' && (
                                  <>
                                    <button
                                      className="button button-secondary small-btn"
                                      onClick={() => setRotateKeyModal(inst)}
                                      title="Rotate API Key"
                                    >
                                      <RotateCw size={12} /> Rotate
                                    </button>
                                    <button
                                      className="button button-secondary small-btn"
                                      onClick={() => setRevokeInstModal(inst)}
                                      title="Revoke Installation"
                                      style={{ color: '#e57373' }}
                                    >
                                      Revoke
                                    </button>
                                  </>
                                )}
                                {canManage && inst.status === 'suspended' && (
                                  <button
                                    className="button button-secondary small-btn"
                                    onClick={async () => {
                                      await adminReactivateBranchInstallation(inst.id);
                                      void loadData(true);
                                    }}
                                  >
                                    Reactivate
                                  </button>
                                )}
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            </div>
          )}
        </div>
      )}

      {/* Ticket Audit Trail Modal */}
      {selectedTicket && (
        <TicketDetailModal
          ticket={selectedTicket}
          onClose={() => setSelectedTicket(null)}
        />
      )}

      {/* Generate Activation Code Modal */}
      {generateCodeModal && (
        <div className="modal-backdrop" onClick={() => setGenerateCodeModal(false)}>
          <div className="modal-container" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>Generate One-Time Activation Code</h3>
              <button className="icon-button" onClick={() => setGenerateCodeModal(false)}>✕</button>
            </div>
            <div className="modal-body">
              {!generatedCodeResult ? (
                <>
                  <p style={{ fontSize: 13, color: '#9fb1c8' }}>
                    Generate a secure, single-use activation code to bind a new branch QMS terminal.
                  </p>
                  <label>Validity Period</label>
                  <select
                    className="toolbar-select"
                    style={{ width: '100%', marginBottom: 16 }}
                    value={codeExpiresHours}
                    onChange={(e) => setCodeExpiresHours(Number(e.target.value))}
                  >
                    <option value={24}>24 Hours (Recommended)</option>
                    <option value={48}>48 Hours</option>
                    <option value={168}>7 Days</option>
                  </select>
                  <button className="button button-primary" onClick={handleGenerateActivationCode}>
                    Create Activation Code
                  </button>
                </>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                  <div className="inline-success">
                    <CheckCircle2 size={16} /> Activation code created successfully.
                  </div>
                  <label>One-Time Code (Copy now — will not be shown again):</label>
                  <div className="secret-box" style={{ fontSize: 18, textAlign: 'center', letterSpacing: 2 }}>
                    {generatedCodeResult.raw_code}
                  </div>
                  <button
                    className="button button-primary"
                    onClick={() => {
                      navigator.clipboard.writeText(generatedCodeResult.raw_code);
                      setCopiedCode(true);
                      setTimeout(() => setCopiedCode(false), 2000);
                    }}
                  >
                    {copiedCode ? <><Check size={14} /> Copied to Clipboard!</> : <><Copy size={14} /> Copy Code</>}
                  </button>
                  <button
                    className="button button-secondary"
                    onClick={() => {
                      setGenerateCodeModal(false);
                      setGeneratedCodeResult(null);
                    }}
                  >
                    Close
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Register Installation Modal */}
      {registerInstModal && (
        <div className="modal-backdrop" onClick={() => setRegisterInstModal(false)}>
          <div className="modal-container" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>Register QMS Installation</h3>
              <button className="icon-button modal-close" onClick={() => setRegisterInstModal(false)} aria-label="Close dialog">
                <X size={18} />
              </button>
            </div>
            <div className="modal-body">
              <label>Installation Code (e.g. branch_main_server)</label>
              <input
                type="text"
                value={instCodeInput}
                onChange={(e) => setInstCodeInput(e.target.value)}
                placeholder="branch_device_code"
              />
              <label>Display Name</label>
              <input
                type="text"
                value={instNameInput}
                onChange={(e) => setInstNameInput(e.target.value)}
                placeholder="Branch Main Server #1"
              />
              <label>Raw API Key (minimum 32 characters)</label>
              <input
                type="text"
                value={instKeyInput}
                onChange={(e) => setInstKeyInput(e.target.value)}
                placeholder="QMS_INST_..."
              />
              <p className="tiny-note">
                Stored using SHA-256 hash. The physical branch computer will store this using Windows DPAPI.
              </p>
              <div style={{ display: 'flex', gap: 10, marginTop: 16 }}>
                <button className="btn btn-primary" onClick={handleRegisterInstallation}>
                  Confirm Registration
                </button>
                <button className="btn btn-secondary" onClick={() => setRegisterInstModal(false)}>
                  Cancel
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Revoke Installation Modal */}
      {revokeInstModal && (
        <div className="modal-backdrop" onClick={() => setRevokeInstModal(null)}>
          <div className="modal-container" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>Revoke Installation Credentials</h3>
              <button className="icon-button modal-close" onClick={() => setRevokeInstModal(null)} aria-label="Close dialog">
                <X size={18} />
              </button>
            </div>
            <div className="modal-body">
              <p style={{ color: 'var(--red-text)', fontSize: 13, marginBottom: 12 }}>
                Revoking this installation will immediately deny edge ingestion from this terminal.
              </p>
              <label>Reason for Revocation</label>
              <input
                type="text"
                value={revokeReason}
                onChange={(e) => setRevokeReason(e.target.value)}
                placeholder="Hardware decommissioning, security rotation..."
              />
              <div style={{ display: 'flex', gap: 10, marginTop: 16 }}>
                <button className="btn btn-danger" onClick={handleRevokeInstallation}>
                  Revoke Now
                </button>
                <button className="btn btn-secondary" onClick={() => setRevokeInstModal(null)}>
                  Cancel
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Rotate Key Modal */}
      {rotateKeyModal && (
        <div className="modal-backdrop" onClick={() => setRotateKeyModal(null)}>
          <div className="modal-container" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>Rotate Installation Credentials</h3>
              <button className="icon-button modal-close" onClick={() => setRotateKeyModal(null)} aria-label="Close dialog">
                <X size={18} />
              </button>
            </div>
            <div className="modal-body">
              <label>New Raw API Key (minimum 32 characters)</label>
              <input
                type="text"
                value={newKeyInput}
                onChange={(e) => setNewKeyInput(e.target.value)}
                placeholder="QMS_INST_NEW_KEY_..."
              />
              <div style={{ display: 'flex', gap: 10, marginTop: 16 }}>
                <button className="btn btn-primary" onClick={handleRotateKey}>
                  Confirm Rotation
                </button>
                <button className="btn btn-secondary" onClick={() => setRotateKeyModal(null)}>
                  Cancel
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
