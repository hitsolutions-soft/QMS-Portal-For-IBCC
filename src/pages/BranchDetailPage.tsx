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
  ExternalLink,
} from 'lucide-react';
import type {
  Branch,
  PageId,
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
  ExecutiveMetrics,
} from '../lib/types';
import {
  loadBranchMonitoringCards,
  loadExecutiveMetrics,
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
  adminSuspendBranchInstallation,
  adminRevokeBranchInstallation,
  adminReactivateBranchInstallation,
} from '../lib/data';
import { canManageBranches } from '../lib/permissions';
import { Badge } from '../components/common/Badge';
import { dispenserStatusLabel } from '../lib/connectivityLabels';
import { StatCard } from '../components/common/StatCard';
import { EmptyState } from '../components/common/EmptyState';
import { SearchInput } from '../components/common/SearchInput';
import { Modal } from '../components/common/Modal';
import { TicketDetailModal } from '../components/modals/TicketDetailModal';
import { OperationalDatePicker } from '../components/common/OperationalDatePicker';
import { formatOperationalDateLabel, useOperationalDate } from '../lib/operationalDate';

export type BranchDetailTab = 'overview' | 'live' | 'staff' | 'tickets' | 'connection';

/** Matches Live Operations / Executive Dashboard: silent branches flip offline within ~1 min. */
const CONNECTIVITY_POLL_MS = 15_000;

interface BranchDetailPageProps {
  branch: Branch;
  roles: PortalRole[];
  hasGlobalAccess: boolean;
  onBack: () => void;
  onEditBranch: (branch: Branch) => void;
  onOpenBranchInNewTab?: (branchId: string, page?: PageId) => void;
}

export function BranchDetailPage({
  branch: initialBranch,
  roles,
  hasGlobalAccess: _hasGlobalAccess,
  onBack,
  onEditBranch,
  onOpenBranchInNewTab,
}: BranchDetailPageProps) {
  const canManage = canManageBranches(roles);
  // Overview figures follow today's Asia/Karachi date (rolling over at midnight)
  // unless a historical date is pinned.
  const { today, selectedDate, isToday, setSelectedDate } = useOperationalDate();
  const selectedDateLabel = formatOperationalDateLabel(selectedDate);
  const [dayMetrics, setDayMetrics] = useState<ExecutiveMetrics | null>(null);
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
  const [suspendInstModal, setSuspendInstModal] = useState<BranchInstallation | null>(null);
  const [suspendReason, setSuspendReason] = useState('');
  const [reactivateInstModal, setReactivateInstModal] = useState<BranchInstallation | null>(null);
  const [reactivateReason, setReactivateReason] = useState('');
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
        dayMetricsRes,
      ] = await Promise.allSettled([
        loadBranchMonitoringCards(),
        loadDepartmentMonitoring(branch.id, selectedDate),
        loadCounterMonitoring(branch.id),
        loadTicketCentralRegistry({ branchId: branch.id, limit: 100 }),
        loadRecentOperationalEvents({ branchId: branch.id, limit: 100 }),
        loadRecentAuditLogs({ branchId: branch.id, limit: 100 }),
        loadBranchInstallations(branch.id),
        loadBranchActivationCodes(branch.id),
        loadFeedbackSummary({ branchId: branch.id, startDate: selectedDate, endDate: selectedDate }),
        loadExecutiveMetrics(branch.id, selectedDate),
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
      setDayMetrics(dayMetricsRes.status === 'fulfilled' ? dayMetricsRes.value : null);
    } catch (err) {
      console.error('Failed to load branch details:', err);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [branch.id, selectedDate]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  // Connectivity is computed when cards are read, so re-read them periodically:
  // without this, a branch that goes silent keeps showing as online until reload.
  useEffect(() => {
    let cancelled = false;
    const timer = setInterval(async () => {
      try {
        const cards = await loadBranchMonitoringCards();
        const found = cards.find((c) => c.branch_id === branch.id);
        if (!cancelled && found) setTelemetry(found);
      } catch (err) {
        console.warn('Branch connectivity refresh failed:', err);
      }
    }, CONNECTIVITY_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [branch.id]);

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

  // Handle Suspend Installation
  async function handleSuspendInstallation() {
    if (!suspendInstModal) return;
    setActionError('');
    setActionSuccess('');
    try {
      await adminSuspendBranchInstallation(
        suspendInstModal.id,
        suspendReason.trim() || 'Suspended by admin'
      );
      setSuspendInstModal(null);
      setSuspendReason('');
      setActionSuccess(`Installation ${suspendInstModal.installation_code} suspended.`);
      void loadData(true);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to suspend installation.');
    }
  }

  // Handle Reactivate Installation (strictly suspended -> active)
  async function handleReactivateInstallation() {
    if (!reactivateInstModal) return;
    setActionError('');
    setActionSuccess('');
    try {
      await adminReactivateBranchInstallation(
        reactivateInstModal.id,
        reactivateReason.trim() || 'Reactivated by admin'
      );
      setReactivateInstModal(null);
      setReactivateReason('');
      setActionSuccess(`Installation ${reactivateInstModal.installation_code} reactivated.`);
      void loadData(true);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to reactivate installation.');
    }
  }

  // Handle Revoke Installation
  async function handleRevokeInstallation() {
    if (!revokeInstModal) return;
    setActionError('');
    setActionSuccess('');
    try {
      await adminRevokeBranchInstallation(revokeInstModal.id, revokeReason.trim() || 'Revoked by admin');
      setRevokeInstModal(null);
      setRevokeReason('');
      setActionSuccess(`Installation ${revokeInstModal.installation_code} permanently revoked.`);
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

  function formatActivityLabel(raw: string): string {
    return raw
      .replaceAll('.', ' ')
      .replaceAll('_', ' ')
      .replace(/^\w/, (c) => c.toUpperCase());
  }

  return (
    <div className="module-container branch-detail-page">
      {/* Top Breadcrumb & Header Bar */}
      <div className="branch-detail-header-card">
        <div className="branch-header-left">
          <button type="button" className="btn btn-secondary btn-sm back-button" onClick={onBack}>
            <ArrowLeft size={14} /> Back to Branches
          </button>
          <div className="branch-title-wrap">
            <div className="branch-avatar">
              <Building2 size={22} />
            </div>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <h2>{branch.name}</h2>
                <Badge variant={branch.status === 'active' ? 'blue' : branch.status === 'maintenance' ? 'amber' : 'red'}>
                  {branch.status.toUpperCase()}
                </Badge>
                <Badge variant={isConnected ? 'green' : 'gray'} dot>
                  {isConnected ? 'ONLINE' : 'OFFLINE'}
                </Badge>
                <Badge variant={branch.qr_tracking_enabled !== false ? 'green' : 'gray'}>
                  {branch.qr_tracking_enabled !== false ? 'QR ON' : 'QR OFF'}
                </Badge>
              </div>
              <p className="branch-meta-subtitle">
                Code: <strong>{branch.code}</strong> <i>·</i> {branch.timezone}
              </p>
            </div>
          </div>
        </div>

        <div className="branch-header-actions">
          {onOpenBranchInNewTab && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => onOpenBranchInNewTab(branch.id, 'dashboard')}
              title="Open this branch dashboard in a new browser tab"
            >
              <ExternalLink size={13} /> New Tab
            </button>
          )}
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => onEditBranch(branch)} disabled={!canManage}>
            Edit Branch
          </button>
          <button
            type="button"
            className={`btn btn-sm ${branch.qr_tracking_enabled !== false ? 'btn-secondary' : 'btn-primary'}`}
            onClick={handleToggleQrTracking}
            disabled={!canManage}
            title="Toggle public QR queue tracking for this branch"
          >
            <QrCode size={13} />
            {branch.qr_tracking_enabled !== false ? 'Disable QR' : 'Enable QR'}
          </button>
          <button type="button" className="icon-button" onClick={() => void loadData()} disabled={refreshing} title="Refresh branch data">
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
          type="button"
          className={`branch-tab-btn ${activeTab === 'overview' ? 'active' : ''}`}
          onClick={() => setActiveTab('overview')}
        >
          <Building2 size={15} />
          <span>Overview</span>
        </button>
        <button
          type="button"
          className={`branch-tab-btn ${activeTab === 'live' ? 'active' : ''}`}
          onClick={() => setActiveTab('live')}
        >
          <Activity size={15} />
          <span>Live Operations</span>
          {telemetry?.active_tickets ? <span className="tab-pill">{telemetry.active_tickets}</span> : null}
        </button>
        <button
          type="button"
          className={`branch-tab-btn ${activeTab === 'staff' ? 'active' : ''}`}
          onClick={() => setActiveTab('staff')}
        >
          <Users size={15} />
          <span>Activity</span>
        </button>
        <button
          type="button"
          className={`branch-tab-btn ${activeTab === 'tickets' ? 'active' : ''}`}
          onClick={() => setActiveTab('tickets')}
        >
          <History size={15} />
          <span>Ticket History</span>
        </button>
        <button
          type="button"
          className={`branch-tab-btn ${activeTab === 'connection' ? 'active' : ''}`}
          onClick={() => setActiveTab('connection')}
        >
          <Radio size={15} />
          <span>Connection &amp; Setup</span>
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
                  {isConnected ? <Wifi size={22} /> : <WifiOff size={22} />}
                </div>
                <div className="health-banner-text">
                  <h3>{isConnected ? 'Branch Server Online' : 'Branch Server Offline — Awaiting Heartbeat'}</h3>
                  <p>
                    {isConnected
                      ? 'Branch server heartbeat received within the last 45 seconds (5-second heartbeat) and syncing normally.'
                      : 'No server heartbeat received within the last 45 seconds: the branch backend/sync service is stopped or unreachable. Local data will sync upon reconnection.'}
                  </p>
                  <p>
                    Dispenser: <strong>{dispenserStatusLabel(telemetry?.dispenser_state, telemetry?.active_dispensers).detail}</strong>
                  </p>
                  <div className="health-metadata-row">
                    <span>
                      Last Heartbeat:{' '}
                      <strong>
                        {telemetry?.last_heartbeat_at
                          ? new Date(telemetry.last_heartbeat_at).toLocaleString('en-US', {
                              timeZone: 'Asia/Karachi',
                              month: 'short',
                              day: 'numeric',
                              hour: '2-digit',
                              minute: '2-digit',
                            })
                          : 'Never recorded'}
                      </strong>
                    </span>
                    <span>
                      Last Sync:{' '}
                      <strong>
                        {telemetry?.last_ingested_at
                          ? new Date(telemetry.last_ingested_at).toLocaleString('en-US', {
                              timeZone: 'Asia/Karachi',
                              month: 'short',
                              day: 'numeric',
                              hour: '2-digit',
                              minute: '2-digit',
                            })
                          : 'Awaiting first sync'}
                      </strong>
                    </span>
                    {telemetry?.last_ip_address && (
                      <span>
                        Branch IP: <strong className="mono">{telemetry.last_ip_address}</strong>
                      </span>
                    )}
                  </div>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 4 }}>
                  <Badge variant={isConnected ? 'green' : 'gray'} dot>
                    {isConnected ? 'SERVER ONLINE' : 'SERVER OFFLINE'}
                  </Badge>
                  <Badge variant={dispenserStatusLabel(telemetry?.dispenser_state, telemetry?.active_dispensers).variant} size="sm">
                    {dispenserStatusLabel(telemetry?.dispenser_state, telemetry?.active_dispensers).text}
                  </Badge>
                </div>
              </div>

              {/* Operational date selector (Asia/Karachi). Today by default. */}
              <div className="dashboard-branch-meta" style={{ marginTop: 12 }}>
                <div className="dashboard-branch-meta-left">
                  <span className="dashboard-meta-item">
                    {isToday ? 'Showing today' : 'Showing historical day'}:{' '}
                    <strong>{selectedDateLabel} (PKT)</strong>
                  </span>
                </div>
                <div className="dashboard-branch-meta-right">
                  <OperationalDatePicker
                    id="branch-detail-date"
                    value={selectedDate}
                    today={today}
                    onChange={setSelectedDate}
                    disabled={refreshing}
                  />
                </div>
              </div>

              {/* Daily KPIs */}
              <div className="metric-grid">
                <StatCard
                  label={isToday ? 'Active Tickets' : 'Tickets Printed'}
                  value={
                    isToday
                      ? String(telemetry?.active_tickets ?? 0)
                      : String(dayMetrics?.issued_today ?? 0)
                  }
                  detail={
                    isToday
                      ? telemetry
                        ? `${telemetry.waiting_tickets} waiting · ${telemetry.serving_tickets} serving · ${dayMetrics?.issued_today ?? 0} printed today`
                        : '0 waiting'
                      : `${dayMetrics?.active_tickets ?? 0} left unresolved on ${selectedDateLabel}`
                  }
                  icon={<Activity size={18} />}
                  tone="amber"
                />
                <StatCard
                  label="Online Counters"
                  value={isToday ? String(telemetry?.active_counters ?? 0) : '—'}
                  detail={
                    !isToday
                      ? 'Live counter status is only available for today'
                      : counters.length > 0
                      ? `of ${counters.length} registered counters`
                      : 'No counters registered'
                  }
                  icon={<Monitor size={18} />}
                  tone="blue"
                />
                <StatCard
                  label={isToday ? 'Served Today' : 'Served'}
                  value={String(dayMetrics?.completed_today ?? telemetry?.completed_today ?? 0)}
                  detail={`Tickets completed on ${selectedDateLabel} (PKT) · ${dayMetrics?.skipped_today ?? 0} skipped`}
                  icon={<CheckCircle2 size={18} />}
                  tone="green"
                />
                <StatCard
                  label="Customer Satisfaction"
                  value={feedbackSummary && feedbackSummary.total_responses > 0 ? `${feedbackSummary.csat_score}%` : '—'}
                  detail={
                    feedbackSummary && feedbackSummary.total_responses > 0
                      ? `${feedbackSummary.total_responses} citizen ratings on ${selectedDateLabel}`
                      : `No ratings on ${selectedDateLabel}`
                  }
                  icon={<Star size={18} />}
                  tone="violet"
                />
              </div>

              {/* Departments Breakdown Table */}
              <section className="panel" style={{ marginTop: 16 }}>
                <div className="panel-heading">
                  <div>
                    <h2>Operational Departments</h2>
                    <p>
                      {isToday
                        ? "Today's workload distribution and queue state per service category"
                        : `Workload per service category on ${selectedDateLabel}`}
                    </p>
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
                          <th>{isToday ? 'COMPLETED TODAY' : 'COMPLETED'}</th>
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
                            style={
                              s <= Math.round(feedbackSummary.avg_rating)
                                ? { color: 'var(--star-filled)', fill: 'var(--star-filled)' }
                                : { color: 'var(--star-empty)', fill: 'none' }
                            }
                          />
                        ))}
                      </div>
                      <span className="feedback-total-label">Based on {feedbackSummary.total_responses} verified submissions on {selectedDateLabel}</span>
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
                <div className="panel-toolbar">
                  <div className="toolbar-left">
                    <SearchInput
                      value={ticketSearch}
                      onChange={setTicketSearch}
                      placeholder="Search ticket number…"
                      className="filter-search"
                    />
                    <div className="filter-select-wrap">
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
                    </div>

                    <div className="filter-select-wrap">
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
                              <strong>{formatActivityLabel(act.type)}</strong>
                            </td>
                            <td>
                              <span>{act.actor}</span>
                            </td>
                            <td>
                              <Badge variant={act.source === 'audit' ? 'violet' : 'blue'} size="sm">
                                {act.source === 'audit' ? 'Head Office' : 'Branch'}
                              </Badge>
                            </td>
                            <td>
                              <span className="tiny-text truncate-cell" title={act.details}>
                                {act.details === '{}' ? '—' : act.details.slice(0, 60)}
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

                <div className="panel-toolbar">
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
                    <h2>Public QR Queue Tracking</h2>
                    <p>Allow citizens to scan printed receipt QR codes for live queue status and feedback</p>
                  </div>
                  <Badge variant={branch.qr_tracking_enabled !== false ? 'green' : 'gray'} dot>
                    {branch.qr_tracking_enabled !== false ? 'ENABLED' : 'DISABLED'}
                  </Badge>
                </div>

                <div style={{ padding: '16px 20px', display: 'flex', flexDirection: 'column', gap: 12 }}>
                  <p style={{ fontSize: 13, color: 'var(--text-secondary)', margin: 0, lineHeight: 1.5 }}>
                    When enabled, citizens can scan the QR code on their printed ticket slip to view live wait estimates and submit optional service feedback.
                  </p>
                  <div style={{ display: 'flex', gap: 10 }}>
                    <button
                      type="button"
                      className={`btn btn-sm ${branch.qr_tracking_enabled !== false ? 'btn-secondary' : 'btn-primary'}`}
                      onClick={handleToggleQrTracking}
                      disabled={!canManage}
                    >
                      <QrCode size={14} />
                      {branch.qr_tracking_enabled !== false ? 'Disable Public Tracking' : 'Enable Public Tracking'}
                    </button>
                  </div>
                </div>
              </section>

              {/* One-Time Branch Activation Codes */}
              <section className="panel" style={{ marginBottom: 16 }}>
                <div className="panel-heading">
                  <div>
                    <h2>Branch Activation Codes</h2>
                    <p>One-time setup codes for linking a branch server to Head Office</p>
                  </div>
                  {canManage && (
                    <button type="button" className="btn btn-primary btn-sm" onClick={() => setGenerateCodeModal(true)}>
                      <Plus size={14} /> Generate Code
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
                    <h2>Registered Branch Servers</h2>
                    <p>Authorized branch server installations syncing queue data with Head Office</p>
                  </div>
                  {canManage && (
                    <button type="button" className="btn btn-primary btn-sm" onClick={() => setRegisterInstModal(true)}>
                      <Plus size={14} /> Register Server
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
                              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                                {canManage && inst.status === 'active' && (
                                  <>
                                    <button
                                      type="button"
                                      className="button button-secondary small-btn"
                                      onClick={() => setSuspendInstModal(inst)}
                                      title="Temporarily suspend branch sync"
                                    >
                                      Suspend
                                    </button>
                                    <button
                                      type="button"
                                      className="button button-secondary small-btn"
                                      onClick={() => setRotateKeyModal(inst)}
                                      title="Rotate API Key"
                                    >
                                      <RotateCw size={12} /> Rotate
                                    </button>
                                    <button
                                      type="button"
                                      className="btn btn-danger btn-sm"
                                      onClick={() => setRevokeInstModal(inst)}
                                      title="Permanently Revoke Installation"
                                    >
                                      Revoke
                                    </button>
                                  </>
                                )}
                                {canManage && inst.status === 'suspended' && (
                                  <>
                                    <button
                                      type="button"
                                      className="button button-secondary small-btn"
                                      onClick={() => setReactivateInstModal(inst)}
                                      title="Reactivate suspended installation"
                                    >
                                      Reactivate
                                    </button>
                                    <button
                                      type="button"
                                      className="button button-secondary small-btn"
                                      onClick={() => setRotateKeyModal(inst)}
                                      title="Rotate API Key"
                                    >
                                      <RotateCw size={12} /> Rotate
                                    </button>
                                    <button
                                      type="button"
                                      className="btn btn-danger btn-sm"
                                      onClick={() => setRevokeInstModal(inst)}
                                      title="Permanently Revoke Installation"
                                    >
                                      Revoke
                                    </button>
                                  </>
                                )}
                                {inst.status === 'revoked' && (
                                  <span
                                    className="tiny-text"
                                    title={inst.revocation_reason || 'Permanently revoked'}
                                  >
                                    Permanently revoked
                                  </span>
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
      <Modal
        isOpen={generateCodeModal}
        onClose={() => {
          setGenerateCodeModal(false);
          setGeneratedCodeResult(null);
        }}
        title="Generate One-Time Activation Code"
        subtitle="Create a secure single-use setup code for binding a new branch QMS terminal"
      >
        {!generatedCodeResult ? (
          <div className="standard-form">
            <div className="form-group">
              <label htmlFor="activation-validity">Validity Period</label>
              <select
                id="activation-validity"
                value={codeExpiresHours}
                onChange={(e) => setCodeExpiresHours(Number(e.target.value))}
              >
                <option value={24}>24 Hours (Recommended)</option>
                <option value={48}>48 Hours</option>
                <option value={168}>7 Days</option>
              </select>
              <span className="field-hint">The code automatically expires after this period if unused.</span>
            </div>
            <div className="modal-actions">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setGenerateCodeModal(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={handleGenerateActivationCode}
              >
                Create Activation Code
              </button>
            </div>
          </div>
        ) : (
          <div className="standard-form">
            <div className="inline-success" style={{ marginTop: 0 }}>
              <CheckCircle2 size={16} /> Activation code created successfully.
            </div>
            <div className="form-group">
              <label>One-Time Code (Copy now — will not be shown again)</label>
              <div className="secret-box" style={{ fontSize: 18, textAlign: 'center', letterSpacing: 2 }}>
                {generatedCodeResult.raw_code}
              </div>
            </div>
            <div className="modal-actions">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => {
                  setGenerateCodeModal(false);
                  setGeneratedCodeResult(null);
                }}
              >
                Close
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  navigator.clipboard.writeText(generatedCodeResult.raw_code);
                  setCopiedCode(true);
                  setTimeout(() => setCopiedCode(false), 2000);
                }}
              >
                {copiedCode ? <><Check size={14} /> Copied to Clipboard</> : <><Copy size={14} /> Copy Code</>}
              </button>
            </div>
          </div>
        )}
      </Modal>

      {/* Register Installation Modal */}
      <Modal
        isOpen={registerInstModal}
        onClose={() => setRegisterInstModal(false)}
        title="Register QMS Installation"
        subtitle="Authorize a physical branch server installation for cloud event ingestion"
      >
        <div className="standard-form">
          <div className="form-group">
            <label htmlFor="inst-code-input">Installation Code</label>
            <input
              id="inst-code-input"
              type="text"
              value={instCodeInput}
              onChange={(e) => setInstCodeInput(e.target.value)}
              placeholder="e.g. branch_main_server"
            />
          </div>
          <div className="form-group">
            <label htmlFor="inst-name-input">Display Name</label>
            <input
              id="inst-name-input"
              type="text"
              value={instNameInput}
              onChange={(e) => setInstNameInput(e.target.value)}
              placeholder="Branch Main Server #1"
            />
          </div>
          <div className="form-group">
            <label htmlFor="inst-key-input">Raw API Key (minimum 32 characters)</label>
            <input
              id="inst-key-input"
              type="text"
              value={instKeyInput}
              onChange={(e) => setInstKeyInput(e.target.value)}
              placeholder="QMS_INST_..."
            />
            <span className="field-hint">
              Stored using SHA-256 hash. The physical branch computer will store this using Windows DPAPI.
            </span>
          </div>
          <div className="modal-actions">
            <button type="button" className="btn btn-secondary" onClick={() => setRegisterInstModal(false)}>
              Cancel
            </button>
            <button type="button" className="btn btn-primary" onClick={handleRegisterInstallation}>
              Confirm Registration
            </button>
          </div>
        </div>
      </Modal>

      {/* Suspend Installation Modal */}
      <Modal
        isOpen={Boolean(suspendInstModal)}
        onClose={() => {
          setSuspendInstModal(null);
          setSuspendReason('');
        }}
        title="Suspend Branch Installation"
        subtitle={suspendInstModal ? `Installation: ${suspendInstModal.installation_code}` : undefined}
      >
        <div className="standard-form">
          <div className="form-group">
            <label htmlFor="suspend-reason-input">Reason for Suspension</label>
            <input
              id="suspend-reason-input"
              type="text"
              value={suspendReason}
              onChange={(e) => setSuspendReason(e.target.value)}
              placeholder="Scheduled maintenance, temporary sync pause…"
            />
            <span className="field-hint">
              Suspending temporarily pauses cloud ingestion (HTTP 403). Unlike revocation, a suspended installation can be reactivated later.
            </span>
          </div>
          <div className="modal-actions">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => {
                setSuspendInstModal(null);
                setSuspendReason('');
              }}
            >
              Cancel
            </button>
            <button type="button" className="btn btn-primary" onClick={handleSuspendInstallation}>
              Suspend Installation
            </button>
          </div>
        </div>
      </Modal>

      {/* Reactivate Installation Modal */}
      <Modal
        isOpen={Boolean(reactivateInstModal)}
        onClose={() => {
          setReactivateInstModal(null);
          setReactivateReason('');
        }}
        title="Reactivate Suspended Installation"
        subtitle={reactivateInstModal ? `Installation: ${reactivateInstModal.installation_code}` : undefined}
      >
        <div className="standard-form">
          <div className="form-group">
            <label htmlFor="reactivate-reason-input">Reason for Reactivation</label>
            <input
              id="reactivate-reason-input"
              type="text"
              value={reactivateReason}
              onChange={(e) => setReactivateReason(e.target.value)}
              placeholder="Maintenance complete, resume branch sync…"
            />
            <span className="field-hint">
              Reactivation resumes cloud synchronization for this suspended installation and records an audit trail entry.
            </span>
          </div>
          <div className="modal-actions">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => {
                setReactivateInstModal(null);
                setReactivateReason('');
              }}
            >
              Cancel
            </button>
            <button type="button" className="btn btn-primary" onClick={handleReactivateInstallation}>
              Confirm Reactivation
            </button>
          </div>
        </div>
      </Modal>

      {/* Revoke Installation Modal */}
      <Modal
        isOpen={Boolean(revokeInstModal)}
        onClose={() => {
          setRevokeInstModal(null);
          setRevokeReason('');
        }}
        title="Revoke Installation Credentials"
        subtitle={revokeInstModal ? `Installation: ${revokeInstModal.installation_code}` : undefined}
      >
        <div className="standard-form">
          <div className="inline-error" style={{ marginTop: 0 }}>
            <AlertCircle size={15} />
            <span>
              Revoking this installation is permanent and irreversible. Its credentials will remain invalid forever and cannot be reactivated; reconnecting requires a new activation code or registration.
            </span>
          </div>
          <div className="form-group">
            <label htmlFor="revoke-reason-input">Reason for Revocation</label>
            <input
              id="revoke-reason-input"
              type="text"
              value={revokeReason}
              onChange={(e) => setRevokeReason(e.target.value)}
              placeholder="Hardware decommissioning, suspected key compromise…"
            />
          </div>
          <div className="modal-actions">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => {
                setRevokeInstModal(null);
                setRevokeReason('');
              }}
            >
              Cancel
            </button>
            <button type="button" className="btn btn-danger" onClick={handleRevokeInstallation}>
              Permanently Revoke
            </button>
          </div>
        </div>
      </Modal>

      {/* Rotate Key Modal */}
      <Modal
        isOpen={Boolean(rotateKeyModal)}
        onClose={() => setRotateKeyModal(null)}
        title="Rotate Installation Credentials"
        subtitle={rotateKeyModal ? `Installation: ${rotateKeyModal.installation_code}` : undefined}
      >
        <div className="standard-form">
          <div className="form-group">
            <label htmlFor="rotate-key-input">New Raw API Key (minimum 32 characters)</label>
            <input
              id="rotate-key-input"
              type="text"
              value={newKeyInput}
              onChange={(e) => setNewKeyInput(e.target.value)}
              placeholder="QMS_INST_NEW_KEY_..."
            />
          </div>
          <div className="modal-actions">
            <button type="button" className="btn btn-secondary" onClick={() => setRotateKeyModal(null)}>
              Cancel
            </button>
            <button type="button" className="btn btn-primary" onClick={handleRotateKey}>
              Confirm Rotation
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
