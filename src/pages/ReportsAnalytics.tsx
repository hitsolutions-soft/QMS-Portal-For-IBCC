import { useState, useEffect, useCallback, useMemo } from 'react';
import {
  BarChart3,
  Building2,
  CheckCircle2,
  Clock,
  Download,
  FileSpreadsheet,
  Printer,
  RefreshCw,
  Search,
  ShieldCheck,
  TrendingUp,
  AlertCircle,
  ExternalLink,
} from 'lucide-react';
import type {
  PortalAccess,
  AnalyticsExecutivePayload,
  BranchComparisonRecord,
  DepartmentWorkloadRecord,
  CounterUtilizationRecord,
  TicketLifecycleRecord,
  SequenceResetRecord,
  SyncHealthRecord,
  TicketCentralRecord,
  CounterMonitoring,
  BranchMonitoringCard,
} from '../lib/types';
import { StatCard } from '../components/common/StatCard';
import { Badge } from '../components/common/Badge';
import { SyncNoticeBanner } from '../components/common/SyncNoticeBanner';
import { BranchDetailModal } from '../components/modals/BranchDetailModal';
import { CounterDetailModal } from '../components/modals/CounterDetailModal';
import { TicketDetailModal } from '../components/modals/TicketDetailModal';
import {
  loadAnalyticsExecutiveSummary,
  loadAnalyticsBranchComparison,
  loadAnalyticsDepartmentWorkload,
  loadAnalyticsCounterUtilization,
  loadAnalyticsTicketLifecycle,
  loadAnalyticsSequenceResetActivity,
  loadAnalyticsSyncHealthHistory,
  logReportExport,
} from '../lib/data';

interface ReportsAnalyticsProps {
  access: PortalAccess;
  hasGlobalAccess: boolean;
}

type ReportType =
  | 'executive_summary'
  | 'branch_comparison'
  | 'department_workload'
  | 'counter_utilization'
  | 'ticket_lifecycle'
  | 'sequence_resets'
  | 'sync_health';

type DatePreset = 'today' | 'yesterday' | 'last_7_days' | 'last_30_days' | 'this_month' | 'custom';

export function ReportsAnalytics({ access, hasGlobalAccess }: ReportsAnalyticsProps) {
  const [reportType, setReportType] = useState<ReportType>('executive_summary');
  const [selectedBranchId, setSelectedBranchId] = useState<string>('all');
  const [datePreset, setDatePreset] = useState<DatePreset>('last_30_days');
  const [customStart, setCustomStart] = useState<string>('');
  const [customEnd, setCustomEnd] = useState<string>('');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  // Pagination for list views
  const [page, setPage] = useState<number>(0);
  const pageSize = 25;

  // Report Data States
  const [executiveData, setExecutiveData] = useState<AnalyticsExecutivePayload | null>(null);
  const [branchComparison, setBranchComparison] = useState<BranchComparisonRecord[]>([]);
  const [departmentWorkload, setDepartmentWorkload] = useState<DepartmentWorkloadRecord[]>([]);
  const [counterUtilization, setCounterUtilization] = useState<CounterUtilizationRecord[]>([]);
  const [ticketLifecycle, setTicketLifecycle] = useState<TicketLifecycleRecord[]>([]);
  const [sequenceResets, setSequenceResets] = useState<SequenceResetRecord[]>([]);
  const [syncHealth, setSyncHealth] = useState<SyncHealthRecord[]>([]);

  // Drill-down Modal States
  const [selectedTicket, setSelectedTicket] = useState<TicketLifecycleRecord | null>(null);
  const [selectedCounter, setSelectedCounter] = useState<CounterUtilizationRecord | null>(null);
  const [selectedBranch, setSelectedBranch] = useState<BranchComparisonRecord | null>(null);

  // Calculate actual Date Range strings (YYYY-MM-DD in Asia/Karachi timezone)
  const computedDateRange = useMemo(() => {
    const now = new Date();
    // Offset for PKT (UTC+5)
    const pktNow = new Date(now.getTime() + (5 * 60 - now.getTimezoneOffset()) * 60000);
    const formatDate = (d: Date) => d.toISOString().split('T')[0];

    const todayStr = formatDate(pktNow);

    if (datePreset === 'today') {
      return { start: todayStr, end: todayStr };
    }
    if (datePreset === 'yesterday') {
      const y = new Date(pktNow);
      y.setDate(y.getDate() - 1);
      const yStr = formatDate(y);
      return { start: yStr, end: yStr };
    }
    if (datePreset === 'last_7_days') {
      const past = new Date(pktNow);
      past.setDate(past.getDate() - 6);
      return { start: formatDate(past), end: todayStr };
    }
    if (datePreset === 'last_30_days') {
      const past = new Date(pktNow);
      past.setDate(past.getDate() - 29);
      return { start: formatDate(past), end: todayStr };
    }
    if (datePreset === 'this_month') {
      const startOfMonth = new Date(pktNow.getFullYear(), pktNow.getMonth(), 1);
      return { start: formatDate(startOfMonth), end: todayStr };
    }
    // Custom
    return {
      start: customStart || todayStr,
      end: customEnd || todayStr,
    };
  }, [datePreset, customStart, customEnd]);

  // Load active report data
  const fetchReportData = useCallback(async () => {
    setLoading(true);
    setError(null);

    const branchParam = selectedBranchId === 'all' ? undefined : selectedBranchId;
    const { start, end } = computedDateRange;

    try {
      if (reportType === 'executive_summary') {
        const data = await loadAnalyticsExecutiveSummary(branchParam, start, end);
        setExecutiveData(data);
      } else if (reportType === 'branch_comparison') {
        const data = await loadAnalyticsBranchComparison(start, end);
        setBranchComparison(data);
      } else if (reportType === 'department_workload') {
        const data = await loadAnalyticsDepartmentWorkload(branchParam, start, end);
        setDepartmentWorkload(data);
      } else if (reportType === 'counter_utilization') {
        const data = await loadAnalyticsCounterUtilization(branchParam, start, end);
        setCounterUtilization(data);
      } else if (reportType === 'ticket_lifecycle') {
        const data = await loadAnalyticsTicketLifecycle({
          branchId: branchParam,
          startDate: start,
          endDate: end,
          search: searchQuery,
          limit: pageSize,
          offset: page * pageSize,
        });
        setTicketLifecycle(data);
      } else if (reportType === 'sequence_resets') {
        const data = await loadAnalyticsSequenceResetActivity({
          branchId: branchParam,
          startDate: start,
          endDate: end,
          limit: pageSize,
          offset: page * pageSize,
        });
        setSequenceResets(data);
      } else if (reportType === 'sync_health') {
        const data = await loadAnalyticsSyncHealthHistory(branchParam, start, end);
        setSyncHealth(data);
      }
    } catch (err: unknown) {
      console.error('Failed to load analytical report:', err);
      setError(err instanceof Error ? err.message : 'Failed to query analytics engine.');
    } finally {
      setLoading(false);
    }
  }, [reportType, selectedBranchId, computedDateRange, searchQuery, page, pageSize]);

  useEffect(() => {
    void fetchReportData();
  }, [fetchReportData]);

  // Format second durations to human readable "Xm Ys"
  function formatSeconds(sec: number | null | undefined): string {
    if (sec === null || sec === undefined) return '—';
    if (sec === 0) return '0s';
    const m = Math.floor(sec / 60);
    const s = Math.round(sec % 60);
    if (m === 0) return `${s}s`;
    return `${m}m ${s}s`;
  }

  // Format ISO timestamps to local Pakistan time display
  function formatDateTime(iso: string | null | undefined): string {
    if (!iso) return '—';
    try {
      const d = new Date(iso);
      return d.toLocaleString('en-PK', {
        timeZone: 'Asia/Karachi',
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
    } catch {
      return iso;
    }
  }

  // Export to CSV
  function handleExportCsv() {
    let headers: string[] = [];
    let rows: (string | number)[][] = [];
    let filename = `qms_${reportType}_${Date.now()}.csv`;

    if (reportType === 'executive_summary' && executiveData) {
      headers = ['Summary Date', 'Issued', 'Called', 'Served', 'Completed', 'Skipped', 'Held', 'Avg Wait (s)', 'Avg Service (s)'];
      rows = executiveData.daily_trends.map((d) => [
        d.summary_date,
        d.issued,
        d.called,
        d.served,
        d.completed,
        d.skipped,
        d.held,
        d.avg_wait_seconds,
        d.avg_service_seconds,
      ]);
    } else if (reportType === 'branch_comparison') {
      headers = ['Branch Code', 'Branch Name', 'Issued', 'Completed', 'Skipped', 'Completion %', 'Avg Wait (s)', 'P90 Wait (s)', 'Avg Service (s)', 'Active Counters', 'Peak Hour'];
      rows = branchComparison.map((b) => [
        b.branch_code,
        `"${b.branch_name.replace(/"/g, '""')}"`,
        b.total_issued,
        b.total_completed,
        b.total_skipped,
        `${b.completion_rate}%`,
        b.avg_wait_seconds,
        b.p90_wait_seconds,
        b.avg_service_seconds,
        b.active_counters,
        `"${b.peak_hour}"`,
      ]);
    } else if (reportType === 'department_workload') {
      headers = ['Branch', 'Department', 'Prefix', 'Issued', 'Completed', 'Skipped', 'Completion %', 'Avg Wait (s)', 'P90 Wait (s)', 'Active Counters', 'Workload %'];
      rows = departmentWorkload.map((d) => [
        `"${d.branch_name.replace(/"/g, '""')}"`,
        `"${d.department_name.replace(/"/g, '""')}"`,
        d.department_prefix,
        d.total_issued,
        d.total_completed,
        d.total_skipped,
        `${d.completion_rate}%`,
        d.avg_wait_seconds,
        d.p90_wait_seconds,
        d.active_counters,
        `${d.workload_percentage}%`,
      ]);
    } else if (reportType === 'counter_utilization') {
      headers = ['Branch', 'Counter #', 'Counter Name', 'Department', 'Operator', 'Tickets Served', 'Total Service (s)', 'Avg Service (s)', 'Status'];
      rows = counterUtilization.map((c) => [
        `"${c.branch_name.replace(/"/g, '""')}"`,
        c.counter_number,
        `"${c.counter_name.replace(/"/g, '""')}"`,
        `"${c.department_name.replace(/"/g, '""')}"`,
        `"${c.operator_username}"`,
        c.tickets_served,
        c.total_service_seconds,
        c.avg_service_seconds,
        c.status,
      ]);
    } else if (reportType === 'ticket_lifecycle') {
      headers = ['Ticket Number', 'Branch', 'Department', 'Counter', 'Status', 'Priority', 'Call Count', 'Issued At', 'Called At', 'Completed At', 'Wait Time (s)', 'Service Time (s)', 'Total Duration (s)'];
      rows = ticketLifecycle.map((t) => [
        t.ticket_number,
        `"${t.branch_name.replace(/"/g, '""')}"`,
        `"${t.department_name.replace(/"/g, '""')}"`,
        `"${t.counter_name}"`,
        t.status,
        t.priority,
        t.call_count,
        t.issued_at,
        t.called_at || '',
        t.completed_at || '',
        t.wait_duration_seconds ?? '',
        t.service_duration_seconds ?? '',
        t.total_duration_seconds ?? '',
      ]);
    } else if (reportType === 'sequence_resets') {
      headers = ['Event ID', 'Branch', 'Event Type', 'Timestamp', 'Actor', 'Reason', 'Previous Seq', 'New Seq', 'IP'];
      rows = sequenceResets.map((s) => [
        s.event_id,
        `"${s.branch_name.replace(/"/g, '""')}"`,
        s.event_type,
        s.occurred_at,
        `"${s.actor_username}"`,
        `"${s.reset_reason.replace(/"/g, '""')}"`,
        s.previous_sequence,
        s.new_sequence,
        s.client_ip || '',
      ]);
    } else if (reportType === 'sync_health') {
      headers = ['Branch Code', 'Branch Name', 'Installation Code', 'Display Name', 'Status', 'Connected', 'Last Heartbeat', 'Last Ingested', 'Events In Period', 'IP Address'];
      rows = syncHealth.map((s) => [
        s.branch_code,
        `"${s.branch_name.replace(/"/g, '""')}"`,
        s.installation_code,
        `"${s.display_name.replace(/"/g, '""')}"`,
        s.status,
        s.is_connected ? 'YES' : 'NO',
        s.last_heartbeat_at || '',
        s.last_ingested_at || '',
        s.events_ingested_period,
        s.last_ip_address || '',
      ]);
    }

    const csvBody = [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
    const blob = new Blob(['\uFEFF' + csvBody], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute('download', filename);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);

    // Audit the export action
    void logReportExport({
      reportType,
      format: 'csv',
      branchId: selectedBranchId === 'all' ? undefined : selectedBranchId,
      dateRange: `${computedDateRange.start} to ${computedDateRange.end}`,
      recordCount: rows.length,
    });
  }

  // Export to JSON
  function handleExportJson() {
    let payloadData: unknown = null;
    let recordCount = 0;

    if (reportType === 'executive_summary') {
      payloadData = executiveData;
      recordCount = executiveData?.daily_trends.length ?? 0;
    } else if (reportType === 'branch_comparison') {
      payloadData = branchComparison;
      recordCount = branchComparison.length;
    } else if (reportType === 'department_workload') {
      payloadData = departmentWorkload;
      recordCount = departmentWorkload.length;
    } else if (reportType === 'counter_utilization') {
      payloadData = counterUtilization;
      recordCount = counterUtilization.length;
    } else if (reportType === 'ticket_lifecycle') {
      payloadData = ticketLifecycle;
      recordCount = ticketLifecycle.length;
    } else if (reportType === 'sequence_resets') {
      payloadData = sequenceResets;
      recordCount = sequenceResets.length;
    } else if (reportType === 'sync_health') {
      payloadData = syncHealth;
      recordCount = syncHealth.length;
    }

    const exportObject = {
      report_title: `QMS Head Office Portal — ${reportType.toUpperCase()}`,
      exported_at: new Date().toISOString(),
      timezone: 'Asia/Karachi (UTC+5)',
      scope: {
        branch: selectedBranchId,
        date_range: computedDateRange,
      },
      record_count: recordCount,
      data: payloadData,
    };

    const blob = new Blob([JSON.stringify(exportObject, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute('download', `qms_${reportType}_${Date.now()}.json`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);

    void logReportExport({
      reportType,
      format: 'json',
      branchId: selectedBranchId === 'all' ? undefined : selectedBranchId,
      dateRange: `${computedDateRange.start} to ${computedDateRange.end}`,
      recordCount,
    });
  }

  // Print / Save to PDF
  function handlePrintPdf() {
    void logReportExport({
      reportType,
      format: 'pdf',
      branchId: selectedBranchId === 'all' ? undefined : selectedBranchId,
      dateRange: `${computedDateRange.start} to ${computedDateRange.end}`,
      recordCount: 1,
    });
    window.print();
  }

  // Active Summary Stats for Executive Tile Row
  const summaryKpi = executiveData?.summary;

  return (
    <div className="module-container">
      <SyncNoticeBanner moduleName="Reports & Historical Analytics Engine" />

      {/* Header & Freshness Information */}
      <div className="analytics-header-row">
        <div>
          <h2>Historical Reports &amp; Analytics</h2>
          <p>Verified organization-wide audit metrics from synchronized branch outboxes</p>
        </div>
        <div className="analytics-freshness-badge">
          <Clock size={13} />
          <span>Fresh as of:</span>
          <strong>{executiveData?.data_freshness_time ? formatDateTime(executiveData.data_freshness_time) : 'Realtime Sync'}</strong>
        </div>
      </div>

      {/* Print-Only Official Header */}
      <div className="print-header">
        <h1>IBCC QMS HEAD OFFICE — OFFICIAL ANALYTICAL REPORT</h1>
        <p><strong>Report:</strong> {reportType.toUpperCase()} | <strong>Date Scope:</strong> {computedDateRange.start} to {computedDateRange.end}</p>
        <p><strong>Generated At:</strong> {formatDateTime(new Date().toISOString())} | <strong>Authority:</strong> Head Office Portal Administrator</p>
      </div>

      {/* Report Generator Controls */}
      <div className="toolbar-card report-controls-card">
        <div className="analytics-controls-grid">
          <div className="form-group">
            <label htmlFor="report-type-select">Analytical Category</label>
            <select
              id="report-type-select"
              value={reportType}
              onChange={(e) => {
                setReportType(e.target.value as ReportType);
                setPage(0);
              }}
              className="toolbar-select"
            >
              <option value="executive_summary">1. Organization Performance &amp; Throughput</option>
              <option value="branch_comparison">2. Multi-Branch Comparative Matrix</option>
              <option value="department_workload">3. Department Workload &amp; Wait Times</option>
              <option value="counter_utilization">4. Counter Efficiency &amp; Hardware Utilization</option>
              <option value="ticket_lifecycle">5. Detailed Ticket Journey &amp; Lifecycle Audit</option>
              <option value="sequence_resets">6. Sequence Resets &amp; Administrative Activity</option>
              <option value="sync_health">7. Branch Ingestion &amp; Sync Health History</option>
            </select>
          </div>

          <div className="form-group">
            <label htmlFor="report-branch-select">Branch Filter</label>
            <select
              id="report-branch-select"
              value={selectedBranchId}
              onChange={(e) => {
                setSelectedBranchId(e.target.value);
                setPage(0);
              }}
              className="toolbar-select"
            >
              <option value="all">All Authorized Branches ({access.branches.length})</option>
              {access.branches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name} ({b.code})
                </option>
              ))}
            </select>
          </div>

          <div className="form-group">
            <label htmlFor="report-date-select">Time Horizon</label>
            <select
              id="report-date-select"
              value={datePreset}
              onChange={(e) => {
                setDatePreset(e.target.value as DatePreset);
                setPage(0);
              }}
              className="toolbar-select"
            >
              <option value="today">Today</option>
              <option value="yesterday">Yesterday</option>
              <option value="last_7_days">Last 7 Days</option>
              <option value="last_30_days">Last 30 Days</option>
              <option value="this_month">Current Month</option>
              <option value="custom">Custom Date Range…</option>
            </select>
          </div>

          {datePreset === 'custom' && (
            <div className="form-group">
              <label>Custom Date Scope</label>
              <div className="custom-date-inputs">
                <input
                  type="date"
                  value={customStart}
                  onChange={(e) => setCustomStart(e.target.value)}
                  placeholder="Start Date"
                />
                <span>to</span>
                <input
                  type="date"
                  value={customEnd}
                  onChange={(e) => setCustomEnd(e.target.value)}
                  placeholder="End Date"
                />
              </div>
            </div>
          )}

          {(reportType === 'ticket_lifecycle' || reportType === 'sequence_resets') && (
            <div className="form-group">
              <label>Search Substring</label>
              <div className="search-input-wrapper">
                <Search size={14} className="search-icon" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Ticket # or keyword..."
                  className="search-input"
                />
              </div>
            </div>
          )}
        </div>

        <div className="report-actions-row">
          <button
            className="button button-primary"
            onClick={() => void fetchReportData()}
            disabled={loading}
          >
            {loading ? (
              <>
                <RefreshCw size={14} className="spin" /> Executing Query…
              </>
            ) : (
              <>
                <BarChart3 size={14} /> Query Analytics Engine
              </>
            )}
          </button>

          <div className="export-menu-group">
            <button className="export-button" onClick={handleExportCsv} title="Download CSV">
              <FileSpreadsheet size={14} /> CSV
            </button>
            <button className="export-button" onClick={handleExportJson} title="Download JSON">
              <Download size={14} /> JSON
            </button>
            <button className="export-button" onClick={handlePrintPdf} title="Print or Save PDF">
              <Printer size={14} /> Print / PDF
            </button>
          </div>
        </div>
      </div>

      {error && (
        <div className="notice-banner notice-error">
          <AlertCircle size={16} />
          <span>{error}</span>
        </div>
      )}

      {/* KPI Stat Cards (Consolidated Scope Totals) */}
      <div className="metric-grid">
        <StatCard
          label="Total Tickets Issued"
          value={String(summaryKpi?.total_issued ?? 0)}
          detail={`${computedDateRange.start} to ${computedDateRange.end}`}
          icon={<Building2 size={18} />}
          tone="blue"
        />
        <StatCard
          label="Tickets Completed"
          value={String(summaryKpi?.total_completed ?? 0)}
          detail={`Completion Rate: ${summaryKpi?.completion_rate ?? 0}%`}
          icon={<CheckCircle2 size={18} />}
          tone="green"
        />
        <StatCard
          label="Average Customer Wait"
          value={formatSeconds(summaryKpi?.avg_wait_seconds)}
          detail={`P90 Wait: ${formatSeconds(summaryKpi?.p90_wait_seconds)} | P95: ${formatSeconds(summaryKpi?.p95_wait_seconds)}`}
          icon={<Clock size={18} />}
          tone="amber"
        />
        <StatCard
          label="SLA Compliance Rate"
          value={`${summaryKpi?.sla_compliance_rate ?? 100}%`}
          detail={`Target wait < 15 min (${summaryKpi?.sla_breach_count ?? 0} breaches)`}
          icon={<TrendingUp size={18} />}
          tone="violet"
        />
      </div>

      {/* Visual Analytics / Trend Charts */}
      {reportType === 'executive_summary' && executiveData && executiveData.daily_trends.length > 0 && (
        <div className="chart-card">
          <div className="chart-header">
            <h3>Daily Throughput &amp; Service Volume Trends</h3>
            <div className="chart-legend">
              <div className="legend-item">
                <div className="legend-color" style={{ background: '#67a7ff' }} />
                <span>Issued Tickets</span>
              </div>
              <div className="legend-item">
                <div className="legend-color" style={{ background: '#53d6a0' }} />
                <span>Completed Tickets</span>
              </div>
            </div>
          </div>

          {/* Accessible SVG Bar Chart */}
          <div className="svg-chart-container">
            <svg viewBox={`0 0 ${Math.max(600, executiveData.daily_trends.length * 60)} 160`}>
              {/* Grid Lines */}
              <line x1="40" y1="20" x2="100%" y2="20" stroke="rgba(155, 177, 213, 0.1)" strokeDasharray="3 3" />
              <line x1="40" y1="80" x2="100%" y2="80" stroke="rgba(155, 177, 213, 0.1)" strokeDasharray="3 3" />
              <line x1="40" y1="140" x2="100%" y2="140" stroke="rgba(155, 177, 213, 0.2)" />

              {(() => {
                const maxVal = Math.max(
                  1,
                  ...executiveData.daily_trends.map((d) => Math.max(d.issued, d.completed))
                );
                return executiveData.daily_trends.map((point, idx) => {
                  const x = 60 + idx * 60;
                  const issuedHeight = (point.issued / maxVal) * 110;
                  const completedHeight = (point.completed / maxVal) * 110;

                  return (
                    <g key={point.summary_date}>
                      {/* Issued Bar */}
                      <rect
                        x={x - 14}
                        y={140 - issuedHeight}
                        width="12"
                        height={issuedHeight}
                        fill="#67a7ff"
                        rx="2"
                      />
                      {/* Completed Bar */}
                      <rect
                        x={x}
                        y={140 - completedHeight}
                        width="12"
                        height={completedHeight}
                        fill="#53d6a0"
                        rx="2"
                      />
                      {/* Date Label */}
                      <text
                        x={x - 2}
                        y="155"
                        fill="#6f839f"
                        fontSize="9"
                        textAnchor="middle"
                        fontFamily="monospace"
                      >
                        {point.summary_date.slice(5)}
                      </text>
                    </g>
                  );
                });
              })()}
            </svg>
          </div>

          {/* Ticket Disposition Breakdown */}
          <div className="disposition-bar-container">
            <div className="chart-header">
              <span style={{ fontSize: '11px', color: '#9bb1d5' }}>Cumulative Ticket Disposition Distribution</span>
              <span style={{ fontSize: '10px', color: '#6f839f' }}>
                Completed ({summaryKpi?.total_completed ?? 0}) | Transferred ({summaryKpi?.total_transferred ?? 0}) | Skipped ({summaryKpi?.total_skipped ?? 0}) | Cancelled ({summaryKpi?.total_cancelled ?? 0})
              </span>
            </div>
            {summaryKpi && summaryKpi.total_issued > 0 && (
              <div className="disposition-bar">
                <div
                  className="disposition-segment completed"
                  style={{ width: `${(summaryKpi.total_completed / summaryKpi.total_issued) * 100}%` }}
                  title={`Completed: ${summaryKpi.total_completed}`}
                />
                <div
                  className="disposition-segment transferred"
                  style={{ width: `${(summaryKpi.total_transferred / summaryKpi.total_issued) * 100}%` }}
                  title={`Transferred: ${summaryKpi.total_transferred}`}
                />
                <div
                  className="disposition-segment skipped"
                  style={{ width: `${(summaryKpi.total_skipped / summaryKpi.total_issued) * 100}%` }}
                  title={`Skipped: ${summaryKpi.total_skipped}`}
                />
                <div
                  className="disposition-segment cancelled"
                  style={{ width: `${(summaryKpi.total_cancelled / summaryKpi.total_issued) * 100}%` }}
                  title={`Cancelled: ${summaryKpi.total_cancelled}`}
                />
              </div>
            )}
          </div>
        </div>
      )}

      {/* Main Report Table Container */}
      <section className="panel">
        <div className="panel-heading">
          <div>
            <h2>
              {reportType === 'executive_summary' && 'Organization Daily Throughput Summary'}
              {reportType === 'branch_comparison' && 'Multi-Branch Comparative Performance Matrix'}
              {reportType === 'department_workload' && 'Department Workload & Wait-Time Analytics'}
              {reportType === 'counter_utilization' && 'Counter Hardware Utilization & Operator Productivity'}
              {reportType === 'ticket_lifecycle' && 'Ticket Journey & Complete Lifecycle Registry'}
              {reportType === 'sequence_resets' && 'Sequence Resets & Administrative Audit Journal'}
              {reportType === 'sync_health' && 'Branch Synchronization Delivery & Heartbeat History'}
            </h2>
            <p>
              Showing records from <strong>{computedDateRange.start}</strong> to <strong>{computedDateRange.end}</strong>
            </p>
          </div>
          <Badge variant="blue">AUDITED POSTGRESQL AGGREGATION</Badge>
        </div>

        {/* 1. Executive Daily Trends Table */}
        {reportType === 'executive_summary' && (
          <div className="table-responsive">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Summary Date</th>
                  <th>Tickets Issued</th>
                  <th>Tickets Called</th>
                  <th>Tickets Served</th>
                  <th>Completed</th>
                  <th>Skipped</th>
                  <th>Held</th>
                  <th>Avg Wait Time</th>
                  <th>Avg Service Time</th>
                </tr>
              </thead>
              <tbody>
                {executiveData && executiveData.daily_trends.length > 0 ? (
                  executiveData.daily_trends.map((row) => (
                    <tr key={row.summary_date}>
                      <td><strong>{row.summary_date}</strong></td>
                      <td>{row.issued}</td>
                      <td>{row.called}</td>
                      <td>{row.served}</td>
                      <td><span className="badge-status-completed">{row.completed}</span></td>
                      <td>{row.skipped}</td>
                      <td>{row.held}</td>
                      <td>{formatSeconds(row.avg_wait_seconds)}</td>
                      <td>{formatSeconds(row.avg_service_seconds)}</td>
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td colSpan={9} style={{ textAlign: 'center', padding: '24px' }}>
                      No daily records found for the selected time horizon.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}

        {/* 2. Branch Comparison Table */}
        {reportType === 'branch_comparison' && (
          <div className="table-responsive">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Branch Code</th>
                  <th>Branch Name</th>
                  <th>Tickets Issued</th>
                  <th>Completed</th>
                  <th>Skipped</th>
                  <th>Completion Rate</th>
                  <th>Avg Wait</th>
                  <th>P90 Wait</th>
                  <th>Avg Service</th>
                  <th>Active Counters</th>
                  <th>Peak Hour</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {branchComparison.length > 0 ? (
                  branchComparison.map((row) => (
                    <tr key={row.branch_id} className="clickable-row" onClick={() => setSelectedBranch(row)}>
                      <td><code>{row.branch_code}</code></td>
                      <td><strong>{row.branch_name}</strong></td>
                      <td>{row.total_issued}</td>
                      <td><span className="badge-status-completed">{row.total_completed}</span></td>
                      <td>{row.total_skipped}</td>
                      <td><strong>{row.completion_rate}%</strong></td>
                      <td>{formatSeconds(row.avg_wait_seconds)}</td>
                      <td>{formatSeconds(row.p90_wait_seconds)}</td>
                      <td>{formatSeconds(row.avg_service_seconds)}</td>
                      <td>{row.active_counters}</td>
                      <td><Badge variant="gray">{row.peak_hour}</Badge></td>
                      <td>
                        <button className="button button-sm button-secondary" onClick={(e) => { e.stopPropagation(); setSelectedBranch(row); }}>
                          <ExternalLink size={12} /> Inspect
                        </button>
                      </td>
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td colSpan={12} style={{ textAlign: 'center', padding: '24px' }}>
                      No comparative branch activity recorded in this period.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}

        {/* 3. Department Workload Table */}
        {reportType === 'department_workload' && (
          <div className="table-responsive">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Branch</th>
                  <th>Department Name</th>
                  <th>Prefix</th>
                  <th>Issued</th>
                  <th>Completed</th>
                  <th>Skipped</th>
                  <th>Held</th>
                  <th>Transferred</th>
                  <th>Completion %</th>
                  <th>Avg Wait</th>
                  <th>P90 Wait</th>
                  <th>Active Counters</th>
                  <th>Workload %</th>
                </tr>
              </thead>
              <tbody>
                {departmentWorkload.length > 0 ? (
                  departmentWorkload.map((row) => (
                    <tr key={`${row.branch_id}-${row.department_id}`}>
                      <td>{row.branch_name}</td>
                      <td><strong>{row.department_name}</strong></td>
                      <td><code>{row.department_prefix}</code></td>
                      <td>{row.total_issued}</td>
                      <td><span className="badge-status-completed">{row.total_completed}</span></td>
                      <td>{row.total_skipped}</td>
                      <td>{row.total_held}</td>
                      <td>{row.total_transferred}</td>
                      <td>{row.completion_rate}%</td>
                      <td>{formatSeconds(row.avg_wait_seconds)}</td>
                      <td>{formatSeconds(row.p90_wait_seconds)}</td>
                      <td>{row.active_counters}</td>
                      <td><Badge variant="blue">{row.workload_percentage}%</Badge></td>
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td colSpan={13} style={{ textAlign: 'center', padding: '24px' }}>
                      No department records matching criteria.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}

        {/* 4. Counter Utilization Table */}
        {reportType === 'counter_utilization' && (
          <div className="table-responsive">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Branch</th>
                  <th>Counter #</th>
                  <th>Counter Name</th>
                  <th>Department</th>
                  <th>Active Operator</th>
                  <th>Tickets Served</th>
                  <th>Total Service Time</th>
                  <th>Avg Service Time</th>
                  <th>Status</th>
                  <th>Online State</th>
                  <th>Last Seen</th>
                </tr>
              </thead>
              <tbody>
                {counterUtilization.length > 0 ? (
                  counterUtilization.map((row) => (
                    <tr key={row.counter_id} className="clickable-row" onClick={() => setSelectedCounter(row)}>
                      <td>{row.branch_name}</td>
                      <td><strong>#{row.counter_number}</strong></td>
                      <td>{row.counter_name}</td>
                      <td>{row.department_name} ({row.department_prefix})</td>
                      <td><code>{row.operator_username}</code></td>
                      <td><strong>{row.tickets_served}</strong></td>
                      <td>{formatSeconds(row.total_service_seconds)}</td>
                      <td>{formatSeconds(row.avg_service_seconds)}</td>
                      <td><Badge variant={row.status === 'serving' ? 'blue' : row.status === 'online' ? 'green' : 'gray'}>{row.status.toUpperCase()}</Badge></td>
                      <td>
                        <span className={`realtime-indicator ${row.is_online ? 'live' : 'connecting'}`}>
                          ● {row.is_online ? 'ONLINE' : 'OFFLINE'}
                        </span>
                      </td>
                      <td>{formatDateTime(row.last_seen_at)}</td>
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td colSpan={11} style={{ textAlign: 'center', padding: '24px' }}>
                      No counter activity logged in the selected scope.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}

        {/* 5. Ticket Lifecycle Registry */}
        {reportType === 'ticket_lifecycle' && (
          <div className="table-responsive">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Ticket #</th>
                  <th>Branch</th>
                  <th>Department</th>
                  <th>Counter</th>
                  <th>Status</th>
                  <th>Priority</th>
                  <th>Call Count</th>
                  <th>Issued At</th>
                  <th>Called At</th>
                  <th>Completed At</th>
                  <th>Wait Time</th>
                  <th>Service Time</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {ticketLifecycle.length > 0 ? (
                  ticketLifecycle.map((row) => (
                    <tr key={row.ticket_id} className="clickable-row" onClick={() => setSelectedTicket(row)}>
                      <td><strong style={{ color: '#67a7ff' }}>{row.ticket_number}</strong></td>
                      <td>{row.branch_name}</td>
                      <td>{row.department_name} ({row.department_prefix})</td>
                      <td>{row.counter_name}</td>
                      <td><span className={`badge-status-${row.status}`}>{row.status.toUpperCase()}</span></td>
                      <td>{row.priority}</td>
                      <td>{row.call_count}</td>
                      <td>{formatDateTime(row.issued_at)}</td>
                      <td>{formatDateTime(row.called_at)}</td>
                      <td>{formatDateTime(row.completed_at)}</td>
                      <td><strong>{formatSeconds(row.wait_duration_seconds)}</strong></td>
                      <td>{formatSeconds(row.service_duration_seconds)}</td>
                      <td>
                        <button className="button button-sm button-secondary" onClick={(e) => { e.stopPropagation(); setSelectedTicket(row); }}>
                          Audit
                        </button>
                      </td>
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td colSpan={13} style={{ textAlign: 'center', padding: '24px' }}>
                      No tickets matching specified filter parameters.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}

        {/* 6. Sequence Resets & Administrative Table */}
        {reportType === 'sequence_resets' && (
          <div className="table-responsive">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Event ID</th>
                  <th>Branch</th>
                  <th>Event Type</th>
                  <th>Occurred At</th>
                  <th>Actor</th>
                  <th>Reason</th>
                  <th>Previous Seq</th>
                  <th>New Seq</th>
                  <th>Client IP</th>
                </tr>
              </thead>
              <tbody>
                {sequenceResets.length > 0 ? (
                  sequenceResets.map((row) => (
                    <tr key={row.event_id}>
                      <td><code style={{ fontSize: '10px' }}>{row.event_id.slice(0, 8)}…</code></td>
                      <td>{row.branch_name}</td>
                      <td><Badge variant="amber">{row.event_type}</Badge></td>
                      <td>{formatDateTime(row.occurred_at)}</td>
                      <td><code>{row.actor_username}</code> ({row.actor_type})</td>
                      <td>{row.reset_reason}</td>
                      <td>{row.previous_sequence}</td>
                      <td><strong>{row.new_sequence}</strong></td>
                      <td>{row.client_ip || '—'}</td>
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td colSpan={9} style={{ textAlign: 'center', padding: '24px' }}>
                      No sequence reset events recorded in this period.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}

        {/* 7. Branch Sync Health History Table */}
        {reportType === 'sync_health' && (
          <div className="table-responsive">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Branch</th>
                  <th>Code</th>
                  <th>Installation Display Name</th>
                  <th>Code</th>
                  <th>Status</th>
                  <th>Connection</th>
                  <th>Last Heartbeat</th>
                  <th>Last Sync Event</th>
                  <th>Latency</th>
                  <th>Ingested Events</th>
                  <th>IP Address</th>
                </tr>
              </thead>
              <tbody>
                {syncHealth.length > 0 ? (
                  syncHealth.map((row) => (
                    <tr key={row.installation_id}>
                      <td><strong>{row.branch_name}</strong></td>
                      <td><code>{row.branch_code}</code></td>
                      <td>{row.display_name}</td>
                      <td><code>{row.installation_code}</code></td>
                      <td><Badge variant={row.status === 'active' ? 'green' : 'gray'}>{row.status.toUpperCase()}</Badge></td>
                      <td>
                        <span className={`realtime-indicator ${row.is_connected ? 'live' : 'connecting'}`}>
                          ● {row.is_connected ? 'CONNECTED' : 'DISCONNECTED'}
                        </span>
                      </td>
                      <td>{formatDateTime(row.last_heartbeat_at)}</td>
                      <td>{formatDateTime(row.last_ingested_at)}</td>
                      <td>{formatSeconds(row.heartbeat_latency_seconds)}</td>
                      <td><strong>{row.events_ingested_period}</strong></td>
                      <td><code>{row.last_ip_address || '—'}</code></td>
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td colSpan={11} style={{ textAlign: 'center', padding: '24px' }}>
                      No branch installation telemetry found.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}

        {/* Pagination Bar for Paginated Views */}
        {(reportType === 'ticket_lifecycle' || reportType === 'sequence_resets') && (
          <div className="pagination-bar">
            <span>Showing page {page + 1} ({pageSize} records per page)</span>
            <div className="pagination-controls">
              <button
                className="button button-sm button-secondary"
                onClick={() => setPage((p) => Math.max(0, p - 1))}
                disabled={page === 0}
              >
                Previous
              </button>
              <button
                className="button button-sm button-secondary"
                onClick={() => setPage((p) => p + 1)}
                disabled={
                  reportType === 'ticket_lifecycle'
                    ? ticketLifecycle.length < pageSize
                    : sequenceResets.length < pageSize
                }
              >
                Next
              </button>
            </div>
          </div>
        )}

        <div className="panel-footnote">
          <ShieldCheck size={14} />
          <span>
            Strict privacy policy applied: Personal patient information (names, phones, CNICs) is excluded at ingestion. All reports reflect cryptographic immutable journal aggregates. {hasGlobalAccess ? 'Organization-wide access scope.' : 'Branch-scoped authorization.'}
          </span>
        </div>
      </section>

      {/* Drill-down Modals */}
      {selectedTicket && (
        <TicketDetailModal
          ticket={selectedTicket as unknown as TicketCentralRecord}
          onClose={() => setSelectedTicket(null)}
        />
      )}

      {selectedCounter && (
        <CounterDetailModal
          counter={selectedCounter as unknown as CounterMonitoring}
          onClose={() => setSelectedCounter(null)}
        />
      )}

      {selectedBranch && (
        <BranchDetailModal
          branch={selectedBranch as unknown as BranchMonitoringCard}
          onClose={() => setSelectedBranch(null)}
        />
      )}
    </div>
  );
}
