import { useEffect, useState, useRef, useMemo } from 'react';
import {
  LayoutDashboard,
  Building2,
  Activity,
  Monitor,
  ArrowLeft,
  ArrowUpRight,
  Plus,
  RefreshCw,
  ExternalLink,
  Wifi,
  WifiOff,
  CheckCircle2,
  Ticket,
  Clock,
  SkipForward,
  BarChart3,
  AlertCircle,
} from 'lucide-react';
import type {
  AuditLog,
  Branch,
  PageId,
  PortalAccess,
  PortalRole,
  ExecutiveMetrics,
  BranchMonitoringCard,
  CounterMonitoring,
  TicketAuditEvent,
  BranchComparisonRecord,
  AnalyticsExecutivePayload,
  CounterUtilizationRecord,
} from '../lib/types';
import {
  loadExecutiveMetrics,
  loadBranchMonitoringCards,
  loadCounterMonitoring,
  loadRecentOperationalEvents,
  loadAnalyticsBranchComparison,
  loadAnalyticsExecutiveSummary,
  loadAnalyticsCounterUtilization,
} from '../lib/data';
import { canManageBranches } from '../lib/permissions';
import { usePreferences } from '../lib/preferences';
import { buildBranchFindings } from '../lib/insights';
import { LineChart, ColumnChart, DonutChart, ChartLegend, StackedBar } from '../components/charts/Charts';
import { FindingsList } from '../components/common/FindingsList';
import { supabase } from '../lib/supabase';
import { StatCard } from '../components/common/StatCard';
import { Badge } from '../components/common/Badge';
import { EmptyState } from '../components/common/EmptyState';
import { PageHeader } from '../components/common/PageHeader';
import { Skeleton, TableSkeleton } from '../components/common/LoadingSkeleton';
import { OperationalDatePicker } from '../components/common/OperationalDatePicker';
import {
  OPERATIONAL_TIMEZONE,
  formatOperationalDateLabel,
  getKarachiDateOffsetString,
  getKarachiDayBounds,
  useOperationalDate,
} from '../lib/operationalDate';

interface ExecutiveDashboardProps {
  access: PortalAccess;
  logs: AuditLog[];
  roles: PortalRole[];
  hasGlobalAccess: boolean;
  isDevBypass?: boolean;
  selectedBranchId: string | null;
  onChangeSelectedBranch: (branchId: string | null) => void;
  onOpenBranchInNewTab: (branchId: string, page?: PageId) => void;
  onNavigate: (page: PageId) => void;
  onOpenBranchDetail: (branchId: string) => void;
  onOpenAddBranch: () => void;
  onOpenInviteUser: () => void;
}

type TrendWindowDays = 7 | 14 | 30;

const EMPTY_EXECUTIVE_METRICS: ExecutiveMetrics = {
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
};

/** Mirrors private.branch_heartbeat_fresh_interval() (45 s = 9 missed 5-second heartbeats). */
const BRANCH_HEARTBEAT_WINDOW_LABEL = '45 s';
/** Connectivity cards are re-read on this cadence so silent (stopped) branches flip offline. */
const TELEMETRY_POLL_MS = 15_000;
/** Realtime bursts (e.g. a 100-event sync batch) are coalesced into one refresh. */
const REALTIME_COALESCE_MS = 750;

/**
 * Connectivity is evaluated server-side against server time
 * (private.branch_heartbeat_fresh_interval), so client clock skew never
 * flips a branch online/offline.
 */
function isBranchHeartbeatOnline(telemetry: BranchMonitoringCard | null): boolean {
  return Boolean(telemetry?.is_connected);
}

function formatSyncTimestamp(iso: string | null | undefined): string {
  if (!iso) return 'No heartbeat yet';
  try {
    return new Date(iso).toLocaleString('en-US', {
      timeZone: OPERATIONAL_TIMEZONE,
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

function formatDuration(sec: number | null | undefined): string {
  if (sec === null || sec === undefined || !Number.isFinite(sec)) return '—';
  if (sec <= 0) return '0s';
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  if (m === 0) return `${s}s`;
  return `${m}m ${s}s`;
}

function formatEventTitle(eventType: string): string {
  const labels: Record<string, string> = {
    'ticket.created': 'Ticket printed',
    'ticket.issued': 'Ticket printed',
    'ticket.called': 'Ticket called',
    'ticket.recalled': 'Ticket recalled',
    'ticket.serving': 'Ticket serving',
    'ticket.completed': 'Ticket served',
    'ticket.skipped': 'Ticket skipped',
    'ticket.held': 'Ticket held',
    'ticket.cancelled': 'Ticket cancelled',
    'ticket.transferred': 'Ticket transferred',
    'counter.status_changed': 'Counter status updated',
    'counter.login': 'Operator signed in',
    'counter.logout': 'Operator signed out',
    'operator.login': 'Operator signed in',
    'operator.logout': 'Operator signed out',
  };
  if (labels[eventType]) return labels[eventType];
  return eventType
    .replaceAll('.', ' ')
    .replaceAll('_', ' ')
    .replace(/^\w/, (c) => c.toUpperCase());
}

function formatEventDetail(evt: TicketAuditEvent): string {
  const ticketNo = typeof evt.payload?.ticket_number === 'string' ? evt.payload.ticket_number : '';
  const counterName = typeof evt.payload?.counter_name === 'string' ? evt.payload.counter_name : '';
  const status = typeof evt.payload?.status === 'string' ? evt.payload.status : '';
  const actor = evt.actor?.username || '';

  const parts: string[] = [];
  if (ticketNo) parts.push(`Ticket ${ticketNo}`);
  if (counterName) parts.push(counterName);
  else if (actor) parts.push(actor);
  if (status) parts.push(`Status: ${status}`);

  return parts.length > 0 ? parts.join(' · ') : 'Branch activity recorded';
}

export function ExecutiveDashboard({
  access,
  logs: _logs,
  roles,
  hasGlobalAccess: _hasGlobalAccess,
  isDevBypass = false,
  selectedBranchId,
  onChangeSelectedBranch,
  onOpenBranchInNewTab,
  onNavigate,
  onOpenBranchDetail,
  onOpenAddBranch,
  onOpenInviteUser: _onOpenInviteUser,
}: ExecutiveDashboardProps) {
  const canAddBranch = canManageBranches(roles);

  const [metrics, setMetrics] = useState<ExecutiveMetrics | null>(null);
  const [branchCards, setBranchCards] = useState<BranchMonitoringCard[]>([]);
  const [todayComparison, setTodayComparison] = useState<BranchComparisonRecord[]>([]);
  const [branchAnalytics, setBranchAnalytics] = useState<AnalyticsExecutivePayload | null>(null);
  const [counterUtilization, setCounterUtilization] = useState<CounterUtilizationRecord[]>([]);
  const [counters, setCounters] = useState<CounterMonitoring[]>([]);
  const [recentEvents, setRecentEvents] = useState<TicketAuditEvent[]>([]);
  const [trendDays, setTrendDays] = useState<TrendWindowDays>(30);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [dashboardError, setDashboardError] = useState('');
  const [, setLastUpdated] = useState<Date>(new Date());
  const [realtimeActive, setRealtimeActive] = useState(false);
  const [networkTrend, setNetworkTrend] = useState<AnalyticsExecutivePayload | null>(null);
  const { dashboardRefreshSeconds } = usePreferences();
  const liveRefreshMs = dashboardRefreshSeconds * 1000;

  const isMountedRef = useRef(true);
  const selectedBranch: Branch | null = useMemo(
    () => (selectedBranchId ? access.branches.find((b) => b.id === selectedBranchId) ?? null : null),
    [access.branches, selectedBranchId]
  );

  const { today, selectedDate, isToday: viewingToday, setSelectedDate } = useOperationalDate();
  // The All Branches view always shows today's live data; individual branch
  // dashboards can be pinned to a historical Asia/Karachi date.
  const viewDate = selectedBranchId ? selectedDate : today;
  const isLiveView = !selectedBranchId || viewingToday;
  const viewKey = `${selectedBranchId ?? 'all'}|${viewDate}|${trendDays}`;

  const viewKeyRef = useRef(viewKey);
  viewKeyRef.current = viewKey;
  const inFlightRef = useRef<Promise<void> | null>(null);
  const rerunRef = useRef(false);

  async function fetchDashboardData(silent = false) {
    if (isDevBypass) {
      setMetrics(EMPTY_EXECUTIVE_METRICS);
      setBranchCards([]);
      setTodayComparison([]);
      setBranchAnalytics(null);
      setNetworkTrend(null);
      setCounterUtilization([]);
      setCounters([]);
      setRecentEvents([]);
      setDashboardError('');
      setLastUpdated(new Date());
      setLoading(false);
      setRefreshing(false);
      return;
    }

    const requestKey = viewKey;
    const isCurrent = () => isMountedRef.current && viewKeyRef.current === requestKey;

    if (!silent) {
      setRefreshing(true);
      setLoading(true);
    }
    setDashboardError('');

    try {
      if (!selectedBranchId) {
        // Level 1: All Branches Dashboard — today's (Asia/Karachi) live data
        const [m, b, cmp, trend] = await Promise.all([
          loadExecutiveMetrics(undefined, viewDate),
          loadBranchMonitoringCards(),
          loadAnalyticsBranchComparison(viewDate, viewDate),
          loadAnalyticsExecutiveSummary(undefined, getKarachiDateOffsetString(13, viewDate), viewDate),
        ]);
        if (isCurrent()) {
          setMetrics(m);
          setBranchCards(b);
          setTodayComparison(cmp);
          setNetworkTrend(trend);
          setBranchAnalytics(null);
          setCounterUtilization([]);
          setCounters([]);
          setRecentEvents([]);
          setLastUpdated(new Date());
        }
      } else {
        // Level 2: Individual Branch View (strictly isolated to selectedBranchId)
        // KPIs, counter output and activity are for the selected Karachi day;
        // the trend window ends on that day.
        const trendStart = getKarachiDateOffsetString(trendDays - 1, viewDate);
        const bounds = getKarachiDayBounds(viewDate);
        const [m, b, c, e, analytics, util] = await Promise.all([
          loadExecutiveMetrics(selectedBranchId, viewDate),
          loadBranchMonitoringCards(),
          loadCounterMonitoring(selectedBranchId),
          loadRecentOperationalEvents({
            limit: 8,
            branchId: selectedBranchId,
            occurredFrom: bounds.start,
            occurredBefore: bounds.end,
          }),
          loadAnalyticsExecutiveSummary(selectedBranchId, trendStart, viewDate),
          loadAnalyticsCounterUtilization(selectedBranchId, viewDate, viewDate),
        ]);
        if (isCurrent()) {
          setMetrics(m);
          setBranchCards(b);
          setCounters(c);
          setRecentEvents(e);
          setBranchAnalytics(analytics);
          setCounterUtilization(util);
          setLastUpdated(new Date());
        }
      }
    } catch (err) {
      console.error('Failed to load dashboard data:', err);
      if (isCurrent()) {
        setDashboardError(err instanceof Error ? err.message : 'Unable to refresh dashboard data.');
      }
    } finally {
      if (isMountedRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }

  // Latest closures for the non-overlapping refresh scheduler.
  const fetchRef = useRef(fetchDashboardData);
  fetchRef.current = fetchDashboardData;

  /** Non-overlapping refresh: concurrent requests collapse into one follow-up run. */
  function requestRefresh(silent = true): Promise<void> {
    if (inFlightRef.current) {
      rerunRef.current = true;
      return inFlightRef.current;
    }
    const run = (async () => {
      try {
        await fetchRef.current(silent);
      } finally {
        inFlightRef.current = null;
        if (rerunRef.current && isMountedRef.current) {
          rerunRef.current = false;
          void requestRefresh(true);
        }
      }
    })();
    inFlightRef.current = run;
    return run;
  }

  /** Lightweight connectivity-only refresh (heartbeat telemetry). */
  const telemetryInFlightRef = useRef(false);
  async function refreshTelemetry() {
    if (isDevBypass || telemetryInFlightRef.current) return;
    telemetryInFlightRef.current = true;
    try {
      const cards = await loadBranchMonitoringCards();
      if (isMountedRef.current) setBranchCards(cards);
    } catch (err) {
      console.warn('Branch connectivity refresh failed:', err);
    } finally {
      telemetryInFlightRef.current = false;
    }
  }
  const refreshTelemetryRef = useRef(refreshTelemetry);
  refreshTelemetryRef.current = refreshTelemetry;
  const requestRefreshRef = useRef(requestRefresh);
  requestRefreshRef.current = requestRefresh;

  useEffect(() => {
    isMountedRef.current = true;
    rerunRef.current = false;
    void fetchDashboardData();

    if (!supabase || isDevBypass) {
      return () => {
        isMountedRef.current = false;
      };
    }

    let dataTimer: ReturnType<typeof setTimeout> | undefined;
    let telemetryTimer: ReturnType<typeof setTimeout> | undefined;
    const scheduleData = () => {
      if (dataTimer) return;
      dataTimer = setTimeout(() => {
        dataTimer = undefined;
        void requestRefreshRef.current(true);
      }, REALTIME_COALESCE_MS);
    };
    const scheduleTelemetry = () => {
      if (telemetryTimer) return;
      telemetryTimer = setTimeout(() => {
        telemetryTimer = undefined;
        void refreshTelemetryRef.current();
      }, REALTIME_COALESCE_MS);
    };

    const channel = supabase
      .channel(`executive-dashboard-realtime-${selectedBranchId || 'all'}-${viewDate}-${trendDays}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'branch_current_tickets' }, () => {
        if (isLiveView) scheduleData();
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'branch_current_counters' }, () => {
        if (isLiveView) scheduleData();
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'branch_daily_summaries' }, () => {
        // Late (offline-buffered) syncs can still change a historical day.
        scheduleData();
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'branch_installation_telemetry' }, () => {
        // Heartbeats only affect connectivity: never trigger a full reload.
        scheduleTelemetry();
      })
      .subscribe((status) => {
        if (isMountedRef.current) {
          setRealtimeActive(status === 'SUBSCRIBED');
        }
      });

    const telemetryInterval = setInterval(() => {
      void refreshTelemetryRef.current();
    }, TELEMETRY_POLL_MS);
    const fullInterval = isLiveView && liveRefreshMs > 0
      ? setInterval(() => {
          void requestRefreshRef.current(true);
        }, liveRefreshMs)
      : undefined;

    return () => {
      isMountedRef.current = false;
      if (dataTimer) clearTimeout(dataTimer);
      if (telemetryTimer) clearTimeout(telemetryTimer);
      clearInterval(telemetryInterval);
      if (fullInterval) clearInterval(fullInterval);
      if (supabase) void supabase.removeChannel(channel);
    };
  }, [isDevBypass, selectedBranchId, trendDays, viewDate, isLiveView, liveRefreshMs]);

  // All Branches ranked rows (dynamic, never hard-coded)
  const rankedBranches = useMemo(() => {
    const cardMap = new Map(branchCards.map((c) => [c.branch_id, c]));
    const cmpMap = new Map(todayComparison.map((c) => [c.branch_id, c]));

    const rows = access.branches.map((branch) => {
      const telemetry = cardMap.get(branch.id) ?? null;
      const todayStats = cmpMap.get(branch.id) ?? null;
      const isOnline = isBranchHeartbeatOnline(telemetry);
      const todayVolume = todayStats?.total_issued ?? 0;
      const servedToday = todayStats?.total_completed ?? telemetry?.completed_today ?? 0;
      const skippedToday = todayStats?.total_skipped ?? 0;
      const activeCounters = telemetry?.active_counters ?? 0;
      const totalCounters = telemetry?.total_counters ?? 0;
      const waitingTickets = telemetry?.waiting_tickets ?? 0;
      const servingTickets = telemetry?.serving_tickets ?? 0;
      const lastContact = telemetry?.last_heartbeat_at || telemetry?.last_ingested_at || null;

      return {
        branch,
        telemetry,
        isOnline,
        todayVolume,
        servedToday,
        skippedToday,
        activeCounters,
        totalCounters,
        waitingTickets,
        servingTickets,
        lastContact,
      };
    });

    rows.sort((a, b) => {
      if (b.todayVolume !== a.todayVolume) return b.todayVolume - a.todayVolume;
      if (b.servedToday !== a.servedToday) return b.servedToday - a.servedToday;
      if (Number(b.isOnline) !== Number(a.isOnline)) return Number(b.isOnline) - Number(a.isOnline);
      if (b.activeCounters !== a.activeCounters) return b.activeCounters - a.activeCounters;
      return a.branch.name.localeCompare(b.branch.name);
    });

    return rows;
  }, [access.branches, branchCards, todayComparison]);

  const selectedTelemetry = useMemo(
    () => (selectedBranchId ? branchCards.find((b) => b.branch_id === selectedBranchId) ?? null : null),
    [branchCards, selectedBranchId]
  );

  // Merge live counter status with period throughput for Individual Branch Analytics View
  const branchCounterRows = useMemo(() => {
    const utilMap = new Map(counterUtilization.map((u) => [u.counter_id, u]));
    const seenIds = new Set<string>();

    const rows = counters.map((c) => {
      seenIds.add(c.counter_id);
      const u = utilMap.get(c.counter_id);
      return {
        counterId: c.counter_id,
        counterName: c.counter_name,
        counterNumber: c.counter_number,
        operatorUsername: c.operator_username || (u?.operator_username && u.operator_username !== 'Unassigned' ? u.operator_username : null),
        isOnline: c.is_online,
        status: c.status,
        currentTicketNumber: c.current_ticket_number,
        ticketsServed: u?.tickets_served ?? 0,
        avgServiceSeconds: u?.avg_service_seconds ?? 0,
        lastSeenAt: c.last_seen_at,
      };
    });

    for (const u of counterUtilization) {
      if (seenIds.has(u.counter_id)) continue;
      rows.push({
        counterId: u.counter_id,
        counterName: u.counter_name,
        counterNumber: u.counter_number,
        operatorUsername: u.operator_username && u.operator_username !== 'Unassigned' ? u.operator_username : null,
        isOnline: u.is_online,
        status: (u.status as CounterMonitoring['status']) || 'offline',
        currentTicketNumber: null,
        ticketsServed: u.tickets_served,
        avgServiceSeconds: u.avg_service_seconds,
        lastSeenAt: u.last_seen_at || '',
      });
    }

    rows.sort((a, b) => {
      if (b.ticketsServed !== a.ticketsServed) return b.ticketsServed - a.ticketsServed;
      if (Number(b.isOnline) !== Number(a.isOnline)) return Number(b.isOnline) - Number(a.isOnline);
      return a.counterNumber - b.counterNumber;
    });

    return rows;
  }, [counters, counterUtilization]);

  // Daily trend series for the selected branch (or the network on the All Branches view).
  // Days without a summary are shown as zero so the time axis stays evenly spaced.
  const trendSeries = useMemo(() => {
    const raw = (selectedBranchId ? branchAnalytics : networkTrend)?.daily_trends ?? [];
    const byDate = new Map(raw.map((p) => [p.summary_date, p]));
    const days = selectedBranchId ? trendDays : 14;
    const dates = Array.from({ length: days }, (_, i) => getKarachiDateOffsetString(days - 1 - i, viewDate));
    const pick = (d: string, k: 'issued' | 'completed' | 'skipped') => byDate.get(d)?.[k] ?? 0;
    return {
      hasData: raw.length > 0,
      labels: dates.map((d) => formatOperationalDateLabel(d).replace(/, \d{4}$/, '')),
      tooltipLabels: dates.map((d) => formatOperationalDateLabel(d)),
      issued: dates.map((d) => pick(d, 'issued')),
      completed: dates.map((d) => pick(d, 'completed')),
      skipped: dates.map((d) => pick(d, 'skipped')),
    };
  }, [branchAnalytics, networkTrend, selectedBranchId, trendDays, viewDate]);

  const registeredCount = access.branches.length;
  const activeRegistrySummary = useMemo(() => {
    const active = access.branches.filter((b) => b.status === 'active').length;
    const maintenance = access.branches.filter((b) => b.status === 'maintenance').length;
    const inactive = access.branches.filter((b) => b.status === 'inactive').length;
    const parts = [`${active} active`];
    if (maintenance > 0) parts.push(`${maintenance} maintenance`);
    if (inactive > 0) parts.push(`${inactive} inactive`);
    return parts.join(' · ');
  }, [access.branches]);

  const onlineBranchesCount = useMemo(
    () => rankedBranches.filter((r) => r.isOnline).length,
    [rankedBranches]
  );
  const offlineBranchesCount = Math.max(0, registeredCount - onlineBranchesCount);

  const totalCountersCount = metrics
    ? metrics.active_counters + metrics.offline_counters
    : counters.length;
  const onlineCountersCount = metrics?.active_counters ?? counters.filter((c) => c.is_online).length;
  const offlineCountersCount = Math.max(0, totalCountersCount - onlineCountersCount);

  const selectedBranchOnline = isBranchHeartbeatOnline(selectedTelemetry);
  const selectedLastContact =
    selectedTelemetry?.last_heartbeat_at || selectedTelemetry?.last_ingested_at || null;

  const karachiDate = viewDate;
  const karachiDateLabel = formatOperationalDateLabel(viewDate);
  const trendStartDate = getKarachiDateOffsetString(trendDays - 1, viewDate);
  const dayLabel = isLiveView ? 'today' : karachiDateLabel;
  const countersUsedOnDay = counterUtilization.filter((u) => u.tickets_served > 0).length;

  const branchSummary = branchAnalytics?.summary ?? null;
  const effectiveAvgWait =
    (metrics?.avg_wait_seconds ?? 0) > 0
      ? metrics?.avg_wait_seconds
      : branchSummary?.avg_wait_seconds;

  const attentionFindings = useMemo(
    () =>
      buildBranchFindings(todayComparison, branchCards, 'today', true).filter((f) => f.severity !== 'good' && f.severity !== 'info'),
    [todayComparison, branchCards]
  );

  const todaySplit = useMemo(() => {
    const issued = metrics?.issued_today ?? 0;
    const served = metrics?.completed_today ?? 0;
    const skipped = metrics?.skipped_today ?? 0;
    const inQueue = (metrics?.waiting_tickets ?? 0) + (metrics?.serving_tickets ?? 0);
    const other = Math.max(0, issued - served - skipped - inQueue);
    return [
      { key: 'served', label: 'Served', value: served, color: 'var(--series-3)' },
      { key: 'queue', label: 'Waiting / at counter', value: inQueue, color: 'var(--series-1)' },
      { key: 'skipped', label: 'Skipped', value: skipped, color: 'var(--series-2)' },
      { key: 'other', label: 'Held / other', value: other, color: 'var(--viz-neutral)' },
    ];
  }, [metrics]);

  // Shared compact Branch Selector rendered inside the Dashboard header
  const headerBranchSelector = (
    <div className="dashboard-header-switcher">
      <Building2 size={14} style={{ color: 'var(--accent-primary)' }} aria-hidden="true" />
      <select
        id="dashboard-branch-switcher"
        aria-label="Select branch view"
        className="dashboard-header-select"
        value={selectedBranchId ?? 'all'}
        onChange={(e) => onChangeSelectedBranch(e.target.value === 'all' ? null : e.target.value)}
      >
        <option value="all">All Branches ({registeredCount})</option>
        {access.branches.map((branch) => (
          <option key={branch.id} value={branch.id}>
            {branch.name} ({branch.code})
          </option>
        ))}
      </select>
    </div>
  );

  // =========================================================================
  // LEVEL 2: INDIVIDUAL BRANCH ANALYTICS VIEW
  // =========================================================================
  if (selectedBranch) {
    return (
      <div className="module-container">
        <PageHeader
          icon={<Building2 size={20} />}
          title={selectedBranch.name}
          subtitle={`Code: ${selectedBranch.code} · ${selectedBranch.timezone} · Individual branch operations and analytics`}
          badge={
            <div className="dashboard-status-badges">
              <Badge
                variant={
                  selectedBranch.status === 'active'
                    ? 'blue'
                    : selectedBranch.status === 'maintenance'
                    ? 'amber'
                    : 'red'
                }
              >
                {selectedBranch.status.toUpperCase()}
              </Badge>
              <Badge variant={selectedBranchOnline ? 'green' : 'gray'} dot>
                {selectedBranchOnline ? 'ONLINE' : 'OFFLINE'}
              </Badge>
            </div>
          }
          actions={
            <>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => onChangeSelectedBranch(null)}
              >
                <ArrowLeft size={14} /> All Branches
              </button>
              {headerBranchSelector}
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => onOpenBranchInNewTab(selectedBranch.id, 'dashboard')}
                title={`Open ${selectedBranch.name} in a separate browser tab`}
              >
                <ExternalLink size={14} /> Open in New Tab
              </button>
              <button
                type="button"
                className="icon-button"
                title="Refresh branch analytics"
                onClick={() => void requestRefresh(false)}
                disabled={refreshing}
                aria-label="Refresh branch analytics"
              >
                <RefreshCw size={15} className={refreshing ? 'spin' : ''} />
              </button>
            </>
          }
        />

        {/* Compact Branch Operational Context & Trend Window Strip */}
        <div className="dashboard-branch-meta">
          <div className="dashboard-branch-meta-left">
            <div className={`realtime-indicator ${isLiveView ? (realtimeActive ? 'live' : 'connecting') : 'historical'}`}>
              <span
                className="status-dot"
                style={{
                  width: 6,
                  height: 6,
                  background: !isLiveView
                    ? 'var(--slate-dot, #94a3b8)'
                    : realtimeActive
                    ? 'var(--green-dot)'
                    : 'var(--amber-dot)',
                }}
              />
              <span>{!isLiveView ? 'Historical' : realtimeActive ? 'Live' : 'Updating'}</span>
            </div>
            <span className="dashboard-meta-item">
              Last Heartbeat / Sync: <strong>{formatSyncTimestamp(selectedLastContact)}</strong>
            </span>
            <span className="dashboard-meta-sep" aria-hidden="true">·</span>
            <span className="dashboard-meta-item">
              Date: <strong>{karachiDateLabel} (PKT)</strong>
            </span>
          </div>

          <div className="dashboard-branch-meta-right">
            <OperationalDatePicker
              id="branch-dashboard-date"
              value={viewDate}
              today={today}
              onChange={setSelectedDate}
              disabled={refreshing && loading}
            />
            <div className="range-pill-group" role="group" aria-label="Trend period">
              {([7, 14, 30] as TrendWindowDays[]).map((days) => (
                <button
                  key={days}
                  type="button"
                  className={`range-pill-btn ${trendDays === days ? 'active' : ''}`}
                  onClick={() => setTrendDays(days)}
                >
                  {days}D
                </button>
              ))}
            </div>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => onOpenBranchDetail(selectedBranch.id)}
            >
              Branch Setup <ArrowUpRight size={13} />
            </button>
          </div>
        </div>

        {dashboardError && (
          <div className="notice-banner notice-error" role="alert">
            <AlertCircle size={16} />
            <span className="notice-error-body">{dashboardError}</span>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void fetchDashboardData()}>
              Retry
            </button>
          </div>
        )}

        {!isLiveView && (
          <div className="notice-banner notice-info" role="status">
            <AlertCircle size={16} />
            <span>
              Showing historical data for <strong>{karachiDateLabel}</strong> (Asia/Karachi). Live counter status is
              hidden. For multi-day periods use Reports.
            </span>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setSelectedDate(null)}>
              Back to Today
            </button>
          </div>
        )}

        {/* Branch-Only 5-Card KPI Strip (Zero cross-branch or overall KPIs) */}
        <div className="metric-grid-5">
          <StatCard
            label={isLiveView ? "Today's Ticket Volume" : 'Ticket Volume'}
            value={metrics ? String(metrics.issued_today) : '—'}
            detail={
              metrics
                ? isLiveView
                  ? `${metrics.waiting_tickets} waiting · ${metrics.serving_tickets} serving`
                  : `Printed on ${karachiDateLabel} · ${metrics.active_tickets} left unresolved`
                : 'Loading queue…'
            }
            icon={<Ticket size={18} />}
            tone="blue"
            accent="blue"
          />
          <StatCard
            label="Served Tickets"
            value={metrics ? String(metrics.completed_today) : '—'}
            detail={
              branchSummary
                ? `${branchSummary.total_completed} served (${branchSummary.completion_rate}%) in ${trendDays}d`
                : `Completed ${dayLabel} (${karachiDateLabel})`
            }
            icon={<CheckCircle2 size={18} />}
            tone="green"
            accent={(metrics?.completed_today ?? 0) > 0 ? 'green' : 'none'}
          />
          <StatCard
            label="Skipped Tickets"
            value={metrics ? String(metrics.skipped_today) : '—'}
            detail={
              branchSummary
                ? `${branchSummary.total_skipped} skipped in last ${trendDays}d`
                : `Skipped ${dayLabel} (${karachiDateLabel})`
            }
            icon={<SkipForward size={18} />}
            tone={(metrics?.skipped_today ?? 0) > 0 ? 'amber' : 'slate'}
          />
          <StatCard
            label={isLiveView ? 'Online Counters' : 'Counters Used'}
            value={
              metrics
                ? isLiveView
                  ? `${onlineCountersCount} / ${totalCountersCount}`
                  : `${countersUsedOnDay} / ${Math.max(totalCountersCount, counterUtilization.length)}`
                : '—'
            }
            detail={
              metrics
                ? isLiveView
                  ? `${metrics.serving_tickets} serving · ${offlineCountersCount} offline`
                  : `Counters that served tickets on ${karachiDateLabel}`
                : 'Checking branch counters…'
            }
            icon={<Monitor size={18} />}
            tone="teal"
            accent={(isLiveView ? onlineCountersCount : countersUsedOnDay) > 0 ? 'green' : 'none'}
          />
          <StatCard
            label="Avg Wait Time"
            value={formatDuration(effectiveAvgWait)}
            detail={
              branchSummary
                ? `Median: ${formatDuration(branchSummary.p50_wait_seconds)} · ${branchSummary.sla_compliance_rate}% ≤ 15m`
                : '15-minute service wait target'
            }
            icon={<Clock size={18} />}
            tone="amber"
          />
        </div>

        {/* Daily Service Trends & Branch Operational Statistics */}
        <div className="dashboard-bento">
          <div className="bento-col">
            <section className="panel">
              <div className="panel-heading">
                <div>
                  <h2>Daily Service Trends</h2>
                  <p>
                    Printed and served tickets at {selectedBranch.name} ({trendStartDate} to {karachiDate}, PKT)
                  </p>
                </div>
                <ChartLegend
                  items={[
                    { name: 'Printed', color: 'var(--series-1)' },
                    { name: 'Served', color: 'var(--series-3)' },
                  ]}
                />
              </div>

              <div className="panel-body">
                {loading ? (
                  <Skeleton height="220px" borderRadius="8px" />
                ) : !trendSeries.hasData ? (
                  <EmptyState
                    icon={<BarChart3 size={22} />}
                    title="No daily service records in this window"
                    text={`No ticket summaries were recorded for ${selectedBranch.name} in the last ${trendDays} days.`}
                    compact
                  />
                ) : (
                  <LineChart
                    labels={trendSeries.labels}
                    tooltipLabels={trendSeries.tooltipLabels}
                    series={[
                      { key: 'issued', name: 'Printed', color: 'var(--series-1)', values: trendSeries.issued },
                      { key: 'completed', name: 'Served', color: 'var(--series-3)', values: trendSeries.completed },
                    ]}
                    ariaLabel={`Daily printed and served tickets for ${selectedBranch.name}`}
                  />
                )}
              </div>
            </section>
          </div>

          <div className="bento-col">
            <section className="panel">
              <div className="panel-heading">
                <div>
                  <h2>Operational Statistics</h2>
                  <p>Connectivity and {trendDays}-day service summary for {selectedBranch.name}</p>
                </div>
              </div>

              <div className="panel-body" style={{ paddingBottom: 4 }}>
                <div className="panel-subhead">Ticket outcomes ({trendDays} days)</div>
                <StackedBar
                  segments={[
                    { key: 'served', label: 'Served', value: branchSummary?.total_completed ?? 0, color: 'var(--series-3)' },
                    { key: 'skipped', label: 'Skipped', value: branchSummary?.total_skipped ?? 0, color: 'var(--series-2)' },
                    {
                      key: 'other',
                      label: 'Not served',
                      value: Math.max(
                        0,
                        (branchSummary?.total_issued ?? 0) - (branchSummary?.total_completed ?? 0) - (branchSummary?.total_skipped ?? 0),
                      ),
                      color: 'var(--viz-neutral)',
                    },
                  ]}
                />
                <ChartLegend
                  items={[
                    { name: `Served ${branchSummary?.total_completed ?? 0}`, color: 'var(--series-3)' },
                    { name: `Skipped ${branchSummary?.total_skipped ?? 0}`, color: 'var(--series-2)' },
                    { name: 'Other / open', color: 'var(--viz-neutral)' },
                  ]}
                />
              </div>
              <div className="settings-list">
                <div className="setting-row">
                  <div>
                    <strong>Administrative Status</strong>
                    <span>Branch registry state</span>
                  </div>
                  <Badge
                    variant={
                      selectedBranch.status === 'active'
                        ? 'blue'
                        : selectedBranch.status === 'maintenance'
                        ? 'amber'
                        : 'red'
                    }
                    size="sm"
                  >
                    {selectedBranch.status.toUpperCase()}
                  </Badge>
                </div>
                <div className="setting-row">
                  <div>
                    <strong>Heartbeat Connectivity</strong>
                    <span>5-second heartbeat · offline after {BRANCH_HEARTBEAT_WINDOW_LABEL} without contact</span>
                  </div>
                  <Badge variant={selectedBranchOnline ? 'green' : 'gray'} dot size="sm">
                    {selectedBranchOnline ? 'ONLINE' : 'OFFLINE'}
                  </Badge>
                </div>
                <div className="setting-row">
                  <div>
                    <strong>Tickets Printed ({trendDays}d)</strong>
                    <span>{branchSummary?.total_called ?? 0} called · {branchSummary?.total_completed ?? 0} served</span>
                  </div>
                  <span className="setting-val">{branchSummary?.total_issued ?? 0}</span>
                </div>
                <div className="setting-row">
                  <div>
                    <strong>Completion Rate ({trendDays}d)</strong>
                    <span>Share of printed tickets served</span>
                  </div>
                  <span className="setting-val">{branchSummary?.completion_rate ?? 0}%</span>
                </div>
                <div className="setting-row">
                  <div>
                    <strong>Within 15-Min Wait Target</strong>
                    <span>{branchSummary?.sla_breach_count ?? 0} exceeded target in {trendDays}d</span>
                  </div>
                  <span className="setting-val">{branchSummary?.sla_compliance_rate ?? 100}%</span>
                </div>
                <div className="setting-row">
                  <div>
                    <strong>Average Service Duration</strong>
                    <span>Mean counter handling time ({trendDays}d)</span>
                  </div>
                  <span className="setting-val">{formatDuration(branchSummary?.avg_service_seconds)}</span>
                </div>
              </div>
            </section>
          </div>
        </div>

        {/* Counter Performance & Recent Activity (Scoped Strictly to This Branch) */}
        <div className="content-grid">
          <section className="panel">
            <div className="panel-heading">
              <div>
                <h2>Counter Performance</h2>
                <p>
                  {isLiveView
                    ? `Live status and today's served output at ${selectedBranch.name}`
                    : `Served output at ${selectedBranch.name} on ${karachiDateLabel}`}
                </p>
              </div>
              {isLiveView ? (
                <Badge variant={onlineCountersCount > 0 ? 'green' : 'gray'} size="sm">
                  {`${onlineCountersCount} / ${totalCountersCount} online`}
                </Badge>
              ) : (
                <Badge variant="gray" size="sm">
                  {`${countersUsedOnDay} used`}
                </Badge>
              )}
            </div>

            {loading ? (
              <TableSkeleton rows={4} cols={5} />
            ) : branchCounterRows.length === 0 ? (
              <EmptyState
                icon={<Monitor size={22} />}
                title="No counters reported"
                text="Service counters will appear here once this branch synchronizes counter telemetry."
                compact
              />
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Counter</th>
                      <th>Status</th>
                      <th>Current Ticket</th>
                      <th>Served ({isLiveView ? 'Today' : karachiDateLabel})</th>
                      <th className="col-right">Last Seen</th>
                    </tr>
                  </thead>
                  <tbody>
                    {branchCounterRows.map((c) => (
                      <tr key={c.counterId}>
                        <td>
                          <strong>{c.counterName}</strong>
                          <span className="sub-id">
                            #{c.counterNumber}{c.operatorUsername ? ` · ${c.operatorUsername}` : ''}
                          </span>
                        </td>
                        <td>
                          {isLiveView ? (
                            <Badge
                              variant={
                                c.isOnline
                                  ? c.status === 'serving'
                                    ? 'blue'
                                    : 'green'
                                  : 'gray'
                              }
                              dot
                              size="sm"
                            >
                              {c.isOnline ? c.status.toUpperCase() : 'OFFLINE'}
                            </Badge>
                          ) : (
                            <span className="text-muted">—</span>
                          )}
                        </td>
                        <td>
                          {!isLiveView ? (
                            <span className="text-muted">—</span>
                          ) : c.currentTicketNumber ? (
                            <span className="code-pill active-ticket-pill">{c.currentTicketNumber}</span>
                          ) : (
                            <span className="text-muted">Idle</span>
                          )}
                        </td>
                        <td>
                          <strong>{c.ticketsServed}</strong>
                          <span className="sub-id">{formatDuration(c.avgServiceSeconds)} avg</span>
                        </td>
                        <td className="col-right">
                          <span className="audit-time">{formatSyncTimestamp(c.lastSeenAt || null)}</span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="panel">
            <div className="panel-heading">
              <div>
                <h2>Recent Branch Activity</h2>
                <p>
                  {isLiveView
                    ? `Today's latest ticket and counter updates at ${selectedBranch.name}`
                    : `Ticket and counter updates at ${selectedBranch.name} on ${karachiDateLabel}`}
                </p>
              </div>
              <button type="button" className="small-link" onClick={() => onNavigate('audit')}>
                System Logs <ArrowUpRight size={13} />
              </button>
            </div>

            {loading ? (
              <TableSkeleton rows={4} cols={2} />
            ) : recentEvents.length === 0 ? (
              <EmptyState
                icon={<Activity size={22} />}
                title={isLiveView ? 'No branch activity today' : 'No branch activity on this date'}
                text={
                  isLiveView
                    ? 'Ticket and counter events for this branch will appear here as activity is recorded today.'
                    : `No ticket or counter events were recorded for this branch on ${karachiDateLabel}.`
                }
                compact
              />
            ) : (
              <div className="activity-list">
                {recentEvents.slice(0, 7).map((evt) => (
                  <div className="activity-row" key={evt.event_id}>
                    <div className="activity-indicator">
                      <Activity size={14} />
                    </div>
                    <div className="activity-main">
                      <strong>{formatEventTitle(evt.event_type)}</strong>
                      <span>{formatEventDetail(evt)}</span>
                    </div>
                    <span className="audit-time">{formatSyncTimestamp(evt.occurred_at)}</span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      </div>
    );
  }

  // =========================================================================
  // LEVEL 1: ALL BRANCHES DASHBOARD (DEFAULT VIEW)
  // =========================================================================
  return (
    <div className="module-container">
      <PageHeader
        icon={<LayoutDashboard size={20} />}
        title="Operations Dashboard"
        subtitle={`Registered IBCC branches, connectivity, and daily performance · ${karachiDateLabel} (PKT)`}
        actions={
          <>
            {headerBranchSelector}
            <button
              type="button"
              className="icon-button"
              title="Refresh dashboard"
              onClick={() => void requestRefresh(false)}
              disabled={refreshing}
              aria-label="Refresh dashboard"
            >
              <RefreshCw size={15} className={refreshing ? 'spin' : ''} />
            </button>
            {canAddBranch && (
              <button type="button" className="btn btn-primary btn-sm" onClick={onOpenAddBranch}>
                <Plus size={14} /> Register Branch
              </button>
            )}
          </>
        }
      />

      {dashboardError && (
        <div className="notice-banner notice-error" role="alert">
          <AlertCircle size={16} />
          <span className="notice-error-body">{dashboardError}</span>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void fetchDashboardData()}>
            Retry
          </button>
        </div>
      )}

      {/* Five Essential All-Branches KPI Cards */}
      <div className="metric-grid-5">
        <StatCard
          label="Total Registered Branches"
          value={String(registeredCount)}
          detail={`Registry: ${activeRegistrySummary}`}
          icon={<Building2 size={18} />}
          tone="blue"
          accent="blue"
        />
        <StatCard
          label="Online Branches"
          value={metrics ? String(onlineBranchesCount) : '—'}
          detail={
            metrics
              ? `Heartbeat within ${BRANCH_HEARTBEAT_WINDOW_LABEL}`
              : 'Checking branch heartbeat…'
          }
          icon={<Wifi size={18} />}
          tone="green"
          accent={onlineBranchesCount > 0 ? 'green' : 'none'}
        />
        <StatCard
          label="Offline Branches"
          value={metrics ? String(offlineBranchesCount) : '—'}
          detail={
            metrics
              ? `No heartbeat in last ${BRANCH_HEARTBEAT_WINDOW_LABEL}`
              : 'Checking branch heartbeat…'
          }
          icon={<WifiOff size={18} />}
          tone={offlineBranchesCount > 0 ? 'amber' : 'slate'}
          accent={offlineBranchesCount > 0 ? 'amber' : 'none'}
        />
        <StatCard
          label="Online Counters"
          value={metrics ? String(onlineCountersCount) : '—'}
          detail={
            metrics
              ? `of ${totalCountersCount} total · ${metrics.serving_tickets} serving`
              : 'Checking counter status…'
          }
          icon={<Monitor size={18} />}
          tone="teal"
          accent={onlineCountersCount > 0 ? 'green' : 'none'}
        />
        <StatCard
          label="Today's Ticket Volume"
          value={metrics ? String(metrics.issued_today) : '—'}
          detail={
            metrics
              ? `${metrics.completed_today} served · ${metrics.skipped_today} skipped`
              : `${karachiDateLabel} (PKT)`
          }
          icon={<Ticket size={18} />}
          tone="blue"
          trend={trendSeries.hasData ? trendSeries.issued : undefined}
        />
      </div>

      {/* Network trend & today's ticket split */}
      <div className="viz-grid-2">
        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>Network Ticket Trend</h2>
              <p>Printed and served tickets across all branches, last 14 days (PKT)</p>
            </div>
            <ChartLegend
              items={[
                { name: 'Printed', color: 'var(--series-1)' },
                { name: 'Served', color: 'var(--series-3)' },
              ]}
            />
          </div>
          <div className="panel-body">
            {loading && !networkTrend ? (
              <Skeleton height="220px" borderRadius="8px" />
            ) : !trendSeries.hasData ? (
              <EmptyState
                icon={<BarChart3 size={22} />}
                title="No ticket history yet"
                text="Daily totals appear here once branches synchronise ticket activity."
                compact
              />
            ) : (
              <LineChart
                labels={trendSeries.labels}
                tooltipLabels={trendSeries.tooltipLabels}
                series={[
                  { key: 'issued', name: 'Printed', color: 'var(--series-1)', values: trendSeries.issued },
                  { key: 'completed', name: 'Served', color: 'var(--series-3)', values: trendSeries.completed },
                ]}
                ariaLabel="Network printed and served tickets for the last 14 days"
              />
            )}
          </div>
        </section>

        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>Today&apos;s Tickets</h2>
              <p>Status of tickets printed today, all branches</p>
            </div>
          </div>
          <div className="panel-body" style={{ justifyContent: 'center' }}>
            {loading && !metrics ? (
              <Skeleton height="150px" borderRadius="8px" />
            ) : (
              <DonutChart
                segments={todaySplit}
                centerValue={String(metrics?.issued_today ?? 0)}
                centerLabel="printed today"
                ariaLabel="Today's tickets by status"
              />
            )}
          </div>
        </section>
      </div>

      {/* Volume by branch & items needing attention */}
      <div className="viz-grid-2">
        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>Today&apos;s Volume by Branch</h2>
              <p>Select a branch column to open its dashboard</p>
            </div>
            <ChartLegend
              items={[
                { name: 'Printed', color: 'var(--series-1)' },
                { name: 'Served', color: 'var(--series-3)' },
                { name: 'Skipped', color: 'var(--series-2)' },
              ]}
            />
          </div>
          <div className="panel-body">
            {loading && rankedBranches.every((r) => r.todayVolume === 0) ? (
              <Skeleton height="220px" borderRadius="8px" />
            ) : rankedBranches.length === 0 ? (
              <EmptyState icon={<Building2 size={22} />} title="No branches registered" text="Register a branch to compare activity." compact />
            ) : (
              <ColumnChart
                categories={rankedBranches.slice(0, 12).map((r) => r.branch.name)}
                series={[
                  { key: 'issued', name: 'Printed', color: 'var(--series-1)', values: rankedBranches.slice(0, 12).map((r) => r.todayVolume) },
                  { key: 'served', name: 'Served', color: 'var(--series-3)', values: rankedBranches.slice(0, 12).map((r) => r.servedToday) },
                  { key: 'skipped', name: 'Skipped', color: 'var(--series-2)', values: rankedBranches.slice(0, 12).map((r) => r.skippedToday) },
                ]}
                onSelectCategory={(i) => onChangeSelectedBranch(rankedBranches[i].branch.id)}
                ariaLabel="Today's printed, served and skipped tickets by branch"
              />
            )}
          </div>
        </section>

        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>Needs Attention</h2>
              <p>Connectivity and service issues detected today</p>
            </div>
            {attentionFindings.length > 0 && (
              <Badge variant="amber" size="sm">{`${attentionFindings.length} open`}</Badge>
            )}
          </div>
          {loading && !metrics ? (
            <TableSkeleton rows={3} cols={1} />
          ) : (
            <FindingsList
              findings={attentionFindings}
              limit={4}
              emptyText="All branches are online and within service targets today."
              onOpenBranch={(id) => onChangeSelectedBranch(id)}
            />
          )}
        </section>
      </div>

      {/* Branch Performance Comparison Table (Dynamically Ranked Highest to Lowest Activity) */}
      <section className="panel">
        <div className="panel-heading">
          <div>
            <h2>Branch Performance Comparison</h2>
            <p>
              Ranked highest to lowest by today’s ticket activity ({karachiDateLabel}, Asia/Karachi) · Heartbeat connectivity is independent of counters
            </p>
          </div>
          <div className="dashboard-panel-meta">
            <div className={`realtime-indicator ${realtimeActive ? 'live' : 'connecting'}`}>
              <span
                className="status-dot"
                style={{
                  width: 6,
                  height: 6,
                  background: realtimeActive ? 'var(--green-dot)' : 'var(--amber-dot)',
                }}
              />
              <span>{realtimeActive ? 'Live' : 'Updating'}</span>
            </div>
            <button type="button" className="small-link" onClick={() => onNavigate('branches')}>
              Manage Branches <ArrowUpRight size={13} />
            </button>
          </div>
        </div>

        {loading ? (
          <TableSkeleton rows={4} cols={7} />
        ) : rankedBranches.length === 0 ? (
          <EmptyState
            icon={<Building2 size={24} />}
            title="No branches registered"
            text="Register an IBCC branch to monitor connectivity, service counters, and daily ticket performance."
            action={
              canAddBranch ? (
                <button type="button" className="btn btn-primary btn-sm" onClick={onOpenAddBranch}>
                  <Plus size={14} /> Register Branch
                </button>
              ) : undefined
            }
          />
        ) : (
          <div className="table-wrap">
            <table className="dashboard-comparison-table">
              <thead>
                <tr>
                  <th style={{ width: 56 }}>Rank</th>
                  <th>Branch</th>
                  <th>Connectivity</th>
                  <th>Admin Status</th>
                  <th>Today’s Volume</th>
                  <th>Served / Skipped</th>
                  <th className="col-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {rankedBranches.map((row, idx) => {
                  const rank = idx + 1;
                  const isTopActive = rank === 1 && row.todayVolume > 0;
                  return (
                    <tr
                      key={row.branch.id}
                      className="clickable-row"
                      onClick={() => onChangeSelectedBranch(row.branch.id)}
                    >
                      <td>
                        <span className={`rank-badge ${isTopActive ? 'top' : ''}`}>
                          {rank}
                        </span>
                      </td>
                      <td>
                        <div className="table-branch">
                          <div className={`branch-symbol ${row.isOnline ? 'online' : ''}`}>
                            <Building2 size={15} />
                          </div>
                          <div>
                            <strong>{row.branch.name}</strong>
                            <span className="sub-id">
                              <span className="mono">{row.branch.code}</span> · {row.activeCounters}/{row.totalCounters} counters
                            </span>
                          </div>
                        </div>
                      </td>
                      <td>
                        <div className="dashboard-connectivity-cell">
                          <Badge variant={row.isOnline ? 'green' : 'gray'} dot size="sm">
                            {row.isOnline ? 'ONLINE' : 'OFFLINE'}
                          </Badge>
                          <span className="sub-id">{formatSyncTimestamp(row.lastContact)}</span>
                        </div>
                      </td>
                      <td>
                        <Badge
                          variant={
                            row.branch.status === 'active'
                              ? 'blue'
                              : row.branch.status === 'maintenance'
                              ? 'amber'
                              : 'red'
                          }
                          size="sm"
                        >
                          {row.branch.status.toUpperCase()}
                        </Badge>
                      </td>
                      <td>
                        <strong className="dashboard-volume-value">{row.todayVolume}</strong>
                        <span className="sub-id">
                          {row.waitingTickets > 0 || row.servingTickets > 0
                            ? `${row.waitingTickets} waiting · ${row.servingTickets} serving`
                            : 'today (PKT)'}
                        </span>
                      </td>
                      <td>
                        <div className="dashboard-served-skipped">
                          <span className="served-count-pill">{row.servedToday} served</span>
                          <span className="skipped-count-text">{row.skippedToday} skipped</span>
                        </div>
                      </td>
                      <td className="col-right">
                        <div className="table-actions">
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={(e) => {
                              e.stopPropagation();
                              onChangeSelectedBranch(row.branch.id);
                            }}
                          >
                            Analytics
                          </button>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            onClick={(e) => {
                              e.stopPropagation();
                              onOpenBranchInNewTab(row.branch.id, 'dashboard');
                            }}
                            title={`Open ${row.branch.name} in a new browser tab`}
                          >
                            <ExternalLink size={12} /> Open in New Tab
                          </button>
                        </div>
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
  );
}
