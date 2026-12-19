import { useState, useEffect, useCallback, useMemo } from 'react';
import {
  FileBarChart2,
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
  PageId,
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
import { EmptyState } from '../components/common/EmptyState';
import { PageHeader } from '../components/common/PageHeader';
import { TableSkeleton } from '../components/common/LoadingSkeleton';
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
import { addDaysToDateString, formatOperationalDateLabel } from '../lib/operationalDate';
import { usePreferences, WAIT_TARGET_SECONDS } from '../lib/preferences';
import { buildBranchFindings } from '../lib/insights';
import { BarList, ChartLegend, ColumnChart, LineChart } from '../components/charts/Charts';
import { FindingsList } from '../components/common/FindingsList';

interface ReportsPageProps {
  access: PortalAccess;
  hasGlobalAccess: boolean;
  isDevBypass?: boolean;
  selectedBranchId: string | null;
  onChangeSelectedBranch: (branchId: string | null) => void;
  onOpenBranchInNewTab: (branchId: string, page?: PageId) => void;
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

function formatSeconds(sec: number | null | undefined): string {
  if (sec === null || sec === undefined) return '—';
  if (sec === 0) return '0s';
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  if (m === 0) return `${s}s`;
  return `${m}m ${s}s`;
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleString('en-PK', {
      timeZone: 'Asia/Karachi',
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

export function ReportsPage({
  access,
  hasGlobalAccess,
  isDevBypass = false,
  selectedBranchId,
  onChangeSelectedBranch,
  onOpenBranchInNewTab,
}: ReportsPageProps) {
  const [reportType, setReportType] = useState<ReportType>('executive_summary');
  const { defaultDateRange } = usePreferences();
  const [datePreset, setDatePreset] = useState<DatePreset>(defaultDateRange);
  const [customStart, setCustomStart] = useState('');
  const [customEnd, setCustomEnd] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState(0);
  const pageSize = 25;

  const [executiveData, setExecutiveData] = useState<AnalyticsExecutivePayload | null>(null);
  const [branchComparison, setBranchComparison] = useState<BranchComparisonRecord[]>([]);
  const [departmentWorkload, setDepartmentWorkload] = useState<DepartmentWorkloadRecord[]>([]);
  const [counterUtilization, setCounterUtilization] = useState<CounterUtilizationRecord[]>([]);
  const [ticketLifecycle, setTicketLifecycle] = useState<TicketLifecycleRecord[]>([]);
  const [sequenceResets, setSequenceResets] = useState<SequenceResetRecord[]>([]);
  const [syncHealth, setSyncHealth] = useState<SyncHealthRecord[]>([]);

  const [selectedTicket, setSelectedTicket] = useState<TicketLifecycleRecord | null>(null);
  const [selectedCounter, setSelectedCounter] = useState<CounterUtilizationRecord | null>(null);
  const [selectedBranch, setSelectedBranch] = useState<BranchComparisonRecord | null>(null);

  const computedDateRange = useMemo(() => {
    const now = new Date();
    const pktNow = new Date(now.getTime() + (5 * 60 - now.getTimezoneOffset()) * 60000);
    const formatDate = (d: Date) => d.toISOString().split('T')[0];
    const todayStr = formatDate(pktNow);

    if (datePreset === 'today') return { start: todayStr, end: todayStr };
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
    return {
      start: customStart || todayStr,
      end: customEnd || todayStr,
    };
  }, [datePreset, customStart, customEnd]);

  const fetchReportData = useCallback(async () => {
    if (isDevBypass) {
      setExecutiveData(null);
      setBranchComparison([]);
      setDepartmentWorkload([]);
      setCounterUtilization([]);
      setTicketLifecycle([]);
      setSequenceResets([]);
      setSyncHealth([]);
      setError(null);
      setLoading(false);
      return;
    }

    setLoading(true);
    setError(null);

    const branchParam = selectedBranchId || undefined;
    const { start, end } = computedDateRange;

    try {
      const summaryPromise = loadAnalyticsExecutiveSummary(branchParam, start, end);

      if (reportType === 'executive_summary') {
        const data = await summaryPromise;
        setExecutiveData(data);
      } else if (reportType === 'branch_comparison') {
        const [summary, data] = await Promise.all([
          summaryPromise,
          loadAnalyticsBranchComparison(start, end),
        ]);
        setExecutiveData(summary);
        setBranchComparison(data);
      } else if (reportType === 'department_workload') {
        const [summary, data] = await Promise.all([
          summaryPromise,
          loadAnalyticsDepartmentWorkload(branchParam, start, end),
        ]);
        setExecutiveData(summary);
        setDepartmentWorkload(data);
      } else if (reportType === 'counter_utilization') {
        const [summary, data] = await Promise.all([
          summaryPromise,
          loadAnalyticsCounterUtilization(branchParam, start, end),
        ]);
        setExecutiveData(summary);
        setCounterUtilization(data);
      } else if (reportType === 'ticket_lifecycle') {
        const [summary, data] = await Promise.all([
          summaryPromise,
          loadAnalyticsTicketLifecycle({
            branchId: branchParam,
            startDate: start,
            endDate: end,
            search: searchQuery,
            limit: pageSize,
            offset: page * pageSize,
          }),
        ]);
        setExecutiveData(summary);
        setTicketLifecycle(data);
      } else if (reportType === 'sequence_resets') {
        const [summary, data] = await Promise.all([
          summaryPromise,
          loadAnalyticsSequenceResetActivity({
            branchId: branchParam,
            startDate: start,
            endDate: end,
            limit: pageSize,
            offset: page * pageSize,
          }),
        ]);
        setExecutiveData(summary);
        setSequenceResets(data);
      } else if (reportType === 'sync_health') {
        const [summary, data] = await Promise.all([
          summaryPromise,
          loadAnalyticsSyncHealthHistory(branchParam, start, end),
        ]);
        setExecutiveData(summary);
        setSyncHealth(data);
      }
    } catch (err: unknown) {
      console.error('Failed to load operational report:', err);
      setError(err instanceof Error ? err.message : 'Failed to query reporting engine.');
    } finally {
      setLoading(false);
    }
  }, [isDevBypass, reportType, selectedBranchId, computedDateRange, searchQuery, page, pageSize]);

  useEffect(() => {
    void fetchReportData();
  }, [fetchReportData]);

  function handleExportCsv() {
    let headers: string[] = [];
    let rows: (string | number)[][] = [];
    const filename = `qms_report_${reportType}_${Date.now()}.csv`;

    if (reportType === 'executive_summary' && executiveData) {
      headers = ['Summary Date', 'Issued', 'Called', 'Served', 'Completed', 'Skipped', 'Held', 'Avg Wait (s)', 'Avg Service (s)'];
      rows = executiveData.daily_trends.map((d) => [
        d.summary_date, d.issued, d.called, d.served, d.completed, d.skipped, d.held, d.avg_wait_seconds, d.avg_service_seconds,
      ]);
    } else if (reportType === 'branch_comparison') {
      headers = ['Branch Code', 'Branch Name', 'Issued', 'Completed', 'Skipped', 'Completion %', 'Avg Wait (s)', 'P90 Wait (s)', 'Avg Service (s)', 'Active Counters', 'Peak Hour'];
      rows = branchComparison.map((b) => [
        b.branch_code, `"${b.branch_name.replace(/"/g, '""')}"`, b.total_issued, b.total_completed, b.total_skipped,
        `${b.completion_rate}%`, b.avg_wait_seconds, b.p90_wait_seconds, b.avg_service_seconds, b.active_counters, `"${b.peak_hour}"`,
      ]);
    } else if (reportType === 'department_workload') {
      headers = ['Branch', 'Department', 'Prefix', 'Issued', 'Completed', 'Skipped', 'Completion %', 'Avg Wait (s)', 'P90 Wait (s)', 'Active Counters', 'Workload %'];
      rows = departmentWorkload.map((d) => [
        `"${d.branch_name.replace(/"/g, '""')}"`, `"${d.department_name.replace(/"/g, '""')}"`, d.department_prefix,
        d.total_issued, d.total_completed, d.total_skipped, `${d.completion_rate}%`, d.avg_wait_seconds, d.p90_wait_seconds,
        d.active_counters, `${d.workload_percentage}%`,
      ]);
    } else if (reportType === 'counter_utilization') {
      headers = ['Branch', 'Counter #', 'Counter Name', 'Department', 'Operator', 'Tickets Served', 'Total Service (s)', 'Avg Service (s)', 'Status'];
      rows = counterUtilization.map((c) => [
        `"${c.branch_name.replace(/"/g, '""')}"`, c.counter_number, `"${c.counter_name.replace(/"/g, '""')}"`,
        `"${c.department_name.replace(/"/g, '""')}"`, `"${c.operator_username}"`, c.tickets_served, c.total_service_seconds,
        c.avg_service_seconds, c.status,
      ]);
    } else if (reportType === 'ticket_lifecycle') {
      headers = ['Ticket Number', 'Branch', 'Department', 'Counter', 'Status', 'Priority', 'Call Count', 'Issued At', 'Called At', 'Completed At', 'Wait Time (s)', 'Service Time (s)', 'Total Duration (s)'];
      rows = ticketLifecycle.map((t) => [
        t.ticket_number, `"${t.branch_name.replace(/"/g, '""')}"`, `"${t.department_name.replace(/"/g, '""')}"`,
        `"${t.counter_name}"`, t.status, t.priority, t.call_count, t.issued_at, t.called_at || '', t.completed_at || '',
        t.wait_duration_seconds ?? '', t.service_duration_seconds ?? '', t.total_duration_seconds ?? '',
      ]);
    } else if (reportType === 'sequence_resets') {
      headers = ['Event ID', 'Branch', 'Event Type', 'Timestamp', 'Actor', 'Reason', 'Previous Seq', 'New Seq', 'IP'];
      rows = sequenceResets.map((s) => [
        s.event_id, `"${s.branch_name.replace(/"/g, '""')}"`, s.event_type, s.occurred_at, `"${s.actor_username}"`,
        `"${s.reset_reason.replace(/"/g, '""')}"`, s.previous_sequence, s.new_sequence, s.client_ip || '',
      ]);
    } else if (reportType === 'sync_health') {
      headers = ['Branch Code', 'Branch Name', 'Installation Code', 'Display Name', 'Status', 'Connected', 'Last Heartbeat', 'Last Ingested', 'Events In Period', 'IP Address'];
      rows = syncHealth.map((s) => [
        s.branch_code, `"${s.branch_name.replace(/"/g, '""')}"`, s.installation_code, `"${s.display_name.replace(/"/g, '""')}"`,
        s.status, s.is_connected ? 'YES' : 'NO', s.last_heartbeat_at || '', s.last_ingested_at || '', s.events_ingested_period, s.last_ip_address || '',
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

    void logReportExport({
      reportType,
      format: 'csv',
      branchId: selectedBranchId || undefined,
      dateRange: `${computedDateRange.start} to ${computedDateRange.end}`,
      recordCount: rows.length,
    });
  }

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
        branch: selectedBranchId ?? 'all',
        date_range: computedDateRange,
      },
      record_count: recordCount,
      data: payloadData,
    };

    const blob = new Blob([JSON.stringify(exportObject, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute('download', `qms_report_${reportType}_${Date.now()}.json`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);

    void logReportExport({
      reportType,
      format: 'json',
      branchId: selectedBranchId || undefined,
      dateRange: `${computedDateRange.start} to ${computedDateRange.end}`,
      recordCount,
    });
  }

  function handlePrintPdf() {
    void logReportExport({
      reportType,
      format: 'pdf',
      branchId: selectedBranchId || undefined,
      dateRange: `${computedDateRange.start} to ${computedDateRange.end}`,
      recordCount: 1,
    });
    window.print();
  }

  const summaryKpi = executiveData?.summary;

  const reportDaily = useMemo(() => {
    const byDate = new Map((executiveData?.daily_trends ?? []).map((p) => [p.summary_date, p]));
    const dates: string[] = [];
    for (let d = computedDateRange.start; d <= computedDateRange.end && dates.length < 400; d = addDaysToDateString(d, 1)) dates.push(d);
    return {
      hasData: byDate.size > 0,
      labels: dates.map((d) => formatOperationalDateLabel(d).replace(/, \d{4}$/, '')),
      tooltipLabels: dates.map((d) => formatOperationalDateLabel(d)),
      issued: dates.map((d) => byDate.get(d)?.issued ?? 0),
      completed: dates.map((d) => byDate.get(d)?.completed ?? 0),
    };
  }, [executiveData, computedDateRange]);

  const reportFindings = useMemo(
    () => (reportType === 'branch_comparison' ? buildBranchFindings(branchComparison, [], `${computedDateRange.start} to ${computedDateRange.end}`) : []),
    [reportType, branchComparison, computedDateRange]
  );

  const reportVisual = (() => {
    if (loading) return null;
    if (reportType === 'executive_summary' && reportDaily.hasData) {
      return (
        <>
          <ChartLegend items={[{ name: 'Printed', color: 'var(--series-1)' }, { name: 'Served', color: 'var(--series-3)' }]} />
          <LineChart
            labels={reportDaily.labels}
            tooltipLabels={reportDaily.tooltipLabels}
            height={220}
            series={[
              { key: 'issued', name: 'Printed', color: 'var(--series-1)', values: reportDaily.issued },
              { key: 'completed', name: 'Served', color: 'var(--series-3)', values: reportDaily.completed },
            ]}
            ariaLabel="Daily printed and served tickets"
          />
        </>
      );
    }
    if (reportType === 'branch_comparison' && branchComparison.length > 0) {
      const rows = [...branchComparison].sort((a, b) => b.total_issued - a.total_issued);
      return (
        <div className="viz-grid-2 even">
          <div>
            <div className="panel-subhead">Tickets by branch</div>
            <ChartLegend
              items={[
                { name: 'Printed', color: 'var(--series-1)' },
                { name: 'Served', color: 'var(--series-3)' },
                { name: 'Skipped', color: 'var(--series-2)' },
              ]}
            />
            <ColumnChart
              categories={rows.map((r) => r.branch_name)}
              height={230}
              series={[
                { key: 'issued', name: 'Printed', color: 'var(--series-1)', values: rows.map((r) => r.total_issued) },
                { key: 'completed', name: 'Served', color: 'var(--series-3)', values: rows.map((r) => r.total_completed) },
                { key: 'skipped', name: 'Skipped', color: 'var(--series-2)', values: rows.map((r) => r.total_skipped) },
              ]}
              ariaLabel="Tickets by branch"
            />
          </div>
          <div>
            <div className="panel-subhead">Average wait (minutes)</div>
            <BarList
              rows={rows
                .filter((r) => r.total_issued > 0)
                .sort((a, b) => b.avg_wait_seconds - a.avg_wait_seconds)
                .map((r) => ({
                  key: r.branch_id,
                  label: r.branch_name,
                  value: Math.round((r.avg_wait_seconds / 60) * 10) / 10,
                  color: r.avg_wait_seconds > WAIT_TARGET_SECONDS ? 'var(--status-critical)' : 'var(--series-1)',
                }))}
              valueFormat={(v) => `${v} min`}
              reference={{ value: WAIT_TARGET_SECONDS / 60, label: '15-minute service target' }}
              emptyText="No waiting times recorded."
            />
          </div>
        </div>
      );
    }
    if (reportType === 'department_workload' && departmentWorkload.some((d) => d.total_issued > 0)) {
      return (
        <BarList
          rows={departmentWorkload
            .filter((d) => d.total_issued > 0)
            .slice(0, 10)
            .map((d) => ({ key: `${d.branch_id}-${d.department_id}`, label: d.department_name, sublabel: d.branch_name, value: d.total_issued }))}
        />
      );
    }
    if (reportType === 'counter_utilization' && counterUtilization.some((c) => c.tickets_served > 0)) {
      return (
        <BarList
          rows={[...counterUtilization]
            .filter((c) => c.tickets_served > 0)
            .sort((a, b) => b.tickets_served - a.tickets_served)
            .slice(0, 10)
            .map((c) => ({ key: c.counter_id, label: c.counter_name, sublabel: c.branch_name, value: c.tickets_served, color: 'var(--series-3)' }))}
        />
      );
    }
    return null;
  })();

  return (
    <div className="module-container">
      <PageHeader
        icon={<FileBarChart2 size={20} />}
        title="Reports"
        subtitle="Operational summaries, branch comparisons, and exportable ticket reports"
        actions={
          <>
            <button type="button" className="btn btn-secondary btn-sm" onClick={handleExportCsv}>
              <FileSpreadsheet size={14} /> Export CSV
            </button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={handleExportJson}>
              <Download size={14} /> Export JSON
            </button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={handlePrintPdf}>
              <Printer size={14} /> Print / PDF
            </button>
          </>
        }
      />

      {/* Print-Only Header */}
      <div className="print-header">
        <h1>HITZ QMS HEAD OFFICE — OFFICIAL OPERATIONAL REPORT</h1>
        <p>
          <strong>Report:</strong> {reportType.toUpperCase()} | <strong>Date Scope:</strong> {computedDateRange.start} to {computedDateRange.end}
        </p>
        <p>
          <strong>Generated At:</strong> {formatDateTime(new Date().toISOString())}
        </p>
      </div>

      {/* Filter & Report Selector Strip */}
      <div className="toolbar-card">
        <div className="analytics-controls-grid">
          <div className="form-group">
            <label htmlFor="report-type-select">Report Dataset</label>
            <select
              id="report-type-select"
              value={reportType}
              onChange={(e) => {
                setReportType(e.target.value as ReportType);
                setPage(0);
              }}
            >
              <option value="executive_summary">Daily Throughput Summary</option>
              <option value="branch_comparison">Branch Comparison</option>
              <option value="department_workload">Department Workload</option>
              <option value="counter_utilization">Counter Utilization</option>
              <option value="ticket_lifecycle">Ticket Lifecycle</option>
              <option value="sequence_resets">Sequence Resets</option>
              <option value="sync_health">Branch Sync Health</option>
            </select>
          </div>

          <div className="form-group">
            <label htmlFor="report-branch-select">Branch Scope</label>
            <select
              id="report-branch-select"
              value={selectedBranchId ?? 'all'}
              onChange={(e) => {
                onChangeSelectedBranch(e.target.value === 'all' ? null : e.target.value);
                setPage(0);
              }}
            >
              <option value="all">All Registered Branches ({access.branches.length})</option>
              {access.branches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name} ({b.code})
                </option>
              ))}
            </select>
          </div>

          <div className="form-group">
            <label htmlFor="report-date-select">Date Range</label>
            <select
              id="report-date-select"
              value={datePreset}
              onChange={(e) => {
                setDatePreset(e.target.value as DatePreset);
                setPage(0);
              }}
            >
              <option value="today">Today</option>
              <option value="yesterday">Yesterday</option>
              <option value="last_7_days">Last 7 Days</option>
              <option value="last_30_days">Last 30 Days</option>
              <option value="this_month">Current Month</option>
              <option value="custom">Custom Range…</option>
            </select>
          </div>

          {datePreset === 'custom' && (
            <div className="form-group">
              <label>Custom Dates</label>
              <div className="custom-date-inputs">
                <input
                  type="date"
                  value={customStart}
                  onChange={(e) => setCustomStart(e.target.value)}
                />
                <span>to</span>
                <input
                  type="date"
                  value={customEnd}
                  onChange={(e) => setCustomEnd(e.target.value)}
                />
              </div>
            </div>
          )}

          {(reportType === 'ticket_lifecycle' || reportType === 'sequence_resets') && (
            <div className="form-group">
              <label htmlFor="report-search-input">Search</label>
              <div className="search-input-wrapper">
                <Search size={14} className="search-icon" />
                <input
                  id="report-search-input"
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Ticket # or keyword…"
                  className="search-field"
                />
              </div>
            </div>
          )}
        </div>

        <div className="report-actions-row">
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => void fetchReportData()}
            disabled={loading}
          >
            <RefreshCw size={13} className={loading ? 'spin' : ''} />
            {loading ? 'Generating…' : 'Run Report'}
          </button>
        </div>
      </div>

      {error && (
        <div className="notice-banner notice-error" role="alert">
          <AlertCircle size={16} />
          <span className="notice-error-body">{error}</span>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void fetchReportData()}>
            Retry
          </button>
        </div>
      )}

      {/* Report Scope Summary KPIs */}
      <div className="metric-grid">
        <StatCard
          label="Printed Tickets"
          value={String(summaryKpi?.total_issued ?? 0)}
          detail={`${computedDateRange.start} to ${computedDateRange.end}`}
          icon={<Building2 size={18} />}
          tone="blue"
          accent="blue"
        />
        <StatCard
          label="Served Tickets"
          value={String(summaryKpi?.total_completed ?? 0)}
          detail={`Completion rate: ${summaryKpi?.completion_rate ?? 0}%`}
          icon={<CheckCircle2 size={18} />}
          tone="green"
        />
        <StatCard
          label="Avg Wait Time"
          value={formatSeconds(summaryKpi?.avg_wait_seconds)}
          detail={`P90: ${formatSeconds(summaryKpi?.p90_wait_seconds)} · P95: ${formatSeconds(summaryKpi?.p95_wait_seconds)}`}
          icon={<Clock size={18} />}
          tone="amber"
        />
        <StatCard
          label="Within 15-Min Target"
          value={`${summaryKpi?.sla_compliance_rate ?? 100}%`}
          detail={`${summaryKpi?.sla_breach_count ?? 0} exceeded 15 min`}
          icon={<TrendingUp size={18} />}
          tone="slate"
          accent={(summaryKpi?.sla_breach_count ?? 0) > 0 ? 'red' : 'none'}
        />
      </div>

      {reportVisual && (
        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>Overview</h2>
              <p>Visual summary of the report below · {computedDateRange.start} to {computedDateRange.end}</p>
            </div>
          </div>
          <div className="panel-body">{reportVisual}</div>
        </section>
      )}

      {reportType === 'branch_comparison' && !loading && reportFindings.length > 0 && (
        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>Findings &amp; Recommendations</h2>
              <p>Issues identified in this branch comparison and suggested next steps</p>
            </div>
          </div>
          <FindingsList findings={reportFindings} />
        </section>
      )}

      {/* Main Report Data Table */}
      <section className="panel">
        <div className="panel-heading">
          <div>
            <h2>
              {reportType === 'executive_summary' && 'Daily Throughput Summary'}
              {reportType === 'branch_comparison' && 'Branch Comparison'}
              {reportType === 'department_workload' && 'Department Workload'}
              {reportType === 'counter_utilization' && 'Counter Utilization'}
              {reportType === 'ticket_lifecycle' && 'Ticket Lifecycle'}
              {reportType === 'sequence_resets' && 'Sequence Resets'}
              {reportType === 'sync_health' && 'Branch Sync Health'}
            </h2>
            <p>
              {computedDateRange.start} to {computedDateRange.end}
              {executiveData?.data_freshness_time ? ` · Updated ${formatDateTime(executiveData.data_freshness_time)}` : ''}
            </p>
          </div>
          <span className="record-count">
            {!selectedBranchId || selectedBranchId === 'all'
              ? (hasGlobalAccess ? 'All branches' : 'Assigned branches')
              : (access.branches.find((b) => b.id === selectedBranchId)?.name ?? 'Selected branch')}
          </span>
        </div>

        {loading ? (
          <TableSkeleton rows={5} cols={6} />
        ) : (
          <>
            {reportType === 'executive_summary' && (
              executiveData && executiveData.daily_trends.length > 0 ? (
                <div className="table-responsive">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Summary Date</th>
                        <th>Issued</th>
                        <th>Called</th>
                        <th>Served</th>
                        <th>Completed</th>
                        <th>Skipped</th>
                        <th>Held</th>
                        <th>Avg Wait</th>
                        <th>Avg Service</th>
                      </tr>
                    </thead>
                    <tbody>
                      {executiveData.daily_trends.map((row) => (
                        <tr key={row.summary_date}>
                          <td><strong>{row.summary_date}</strong></td>
                          <td>{row.issued}</td>
                          <td>{row.called}</td>
                          <td>{row.served}</td>
                          <td><span className="badge-status-completed">{row.completed}</span></td>
                          <td>{row.skipped}</td>
                          <td>{row.held}</td>
                          <td className="mono">{formatSeconds(row.avg_wait_seconds)}</td>
                          <td className="mono">{formatSeconds(row.avg_service_seconds)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <EmptyState
                  icon={<FileBarChart2 size={24} />}
                  title="No daily summary records found"
                  text="No daily throughput summaries exist for the selected branch and date range."
                />
              )
            )}

            {reportType === 'branch_comparison' && (
              branchComparison.length > 0 ? (
                <div className="table-responsive">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Code</th>
                        <th>Branch Name</th>
                        <th>Issued</th>
                        <th>Completed</th>
                        <th>Skipped</th>
                        <th>Completion</th>
                        <th>Avg Wait</th>
                        <th>P90 Wait</th>
                        <th>Counters</th>
                        <th>Peak Hour</th>
                        <th className="col-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {branchComparison.map((row) => (
                        <tr key={row.branch_id} className="clickable-row" onClick={() => setSelectedBranch(row)}>
                          <td><span className="code-pill">{row.branch_code}</span></td>
                          <td><strong>{row.branch_name}</strong></td>
                          <td>{row.total_issued}</td>
                          <td><span className="badge-status-completed">{row.total_completed}</span></td>
                          <td>{row.total_skipped}</td>
                          <td><strong>{row.completion_rate}%</strong></td>
                          <td className="mono">{formatSeconds(row.avg_wait_seconds)}</td>
                          <td className="mono">{formatSeconds(row.p90_wait_seconds)}</td>
                          <td>{row.active_counters}</td>
                          <td><Badge variant="gray" size="sm">{row.peak_hour}</Badge></td>
                          <td className="col-right">
                            <div className="table-actions">
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setSelectedBranch(row);
                                }}
                              >
                                Inspect
                              </button>
                              <button
                                type="button"
                                className="btn btn-ghost btn-sm"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onOpenBranchInNewTab(row.branch_id, 'dashboard');
                                }}
                                title={`Open ${row.branch_name} in a new tab`}
                              >
                                <ExternalLink size={12} /> New Tab
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <EmptyState
                  icon={<Building2 size={24} />}
                  title="No comparative branch activity"
                  text="No multi-branch performance metrics were recorded for the selected date range."
                />
              )
            )}

            {reportType === 'department_workload' && (
              departmentWorkload.length > 0 ? (
                <div className="table-responsive">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Branch</th>
                        <th>Department</th>
                        <th>Prefix</th>
                        <th>Issued</th>
                        <th>Completed</th>
                        <th>Skipped</th>
                        <th>Held</th>
                        <th>Completion</th>
                        <th>Avg Wait</th>
                        <th>P90 Wait</th>
                        <th>Workload</th>
                      </tr>
                    </thead>
                    <tbody>
                      {departmentWorkload.map((row) => (
                        <tr key={`${row.branch_id}-${row.department_id}`}>
                          <td>{row.branch_name}</td>
                          <td><strong>{row.department_name}</strong></td>
                          <td><span className="code-pill">{row.department_prefix}</span></td>
                          <td>{row.total_issued}</td>
                          <td><span className="badge-status-completed">{row.total_completed}</span></td>
                          <td>{row.total_skipped}</td>
                          <td>{row.total_held}</td>
                          <td>{row.completion_rate}%</td>
                          <td className="mono">{formatSeconds(row.avg_wait_seconds)}</td>
                          <td className="mono">{formatSeconds(row.p90_wait_seconds)}</td>
                          <td><Badge variant="blue" size="sm">{row.workload_percentage}%</Badge></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <EmptyState
                  icon={<FileBarChart2 size={24} />}
                  title="No department workload records"
                  text="No department activity matches the selected branch and date criteria."
                />
              )
            )}

            {reportType === 'counter_utilization' && (
              counterUtilization.length > 0 ? (
                <div className="table-responsive">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Branch</th>
                        <th>Counter</th>
                        <th>Department</th>
                        <th>Operator</th>
                        <th>Served</th>
                        <th>Total Service</th>
                        <th>Avg Service</th>
                        <th>Status</th>
                        <th>State</th>
                        <th>Last Seen</th>
                      </tr>
                    </thead>
                    <tbody>
                      {counterUtilization.map((row) => (
                        <tr key={row.counter_id} className="clickable-row" onClick={() => setSelectedCounter(row)}>
                          <td>{row.branch_name}</td>
                          <td><strong>#{row.counter_number} · {row.counter_name}</strong></td>
                          <td>{row.department_name} ({row.department_prefix})</td>
                          <td className="mono">{row.operator_username}</td>
                          <td><strong>{row.tickets_served}</strong></td>
                          <td className="mono">{formatSeconds(row.total_service_seconds)}</td>
                          <td className="mono">{formatSeconds(row.avg_service_seconds)}</td>
                          <td>
                            <Badge variant={row.status === 'serving' ? 'blue' : row.status === 'online' ? 'green' : 'gray'} size="sm">
                              {row.status}
                            </Badge>
                          </td>
                          <td>
                            <Badge variant={row.is_online ? 'green' : 'amber'} dot size="sm">
                              {row.is_online ? 'ONLINE' : 'OFFLINE'}
                            </Badge>
                          </td>
                          <td className="mono">{formatDateTime(row.last_seen_at)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <EmptyState
                  icon={<FileBarChart2 size={24} />}
                  title="No counter utilization logged"
                  text="No counter service activity was recorded within the selected scope."
                />
              )
            )}

            {reportType === 'ticket_lifecycle' && (
              ticketLifecycle.length > 0 ? (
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
                        <th>Calls</th>
                        <th>Issued</th>
                        <th>Wait Time</th>
                        <th>Service Time</th>
                        <th className="col-right">Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {ticketLifecycle.map((row) => (
                        <tr key={row.ticket_id} className="clickable-row" onClick={() => setSelectedTicket(row)}>
                          <td><strong style={{ color: 'var(--accent-primary)' }}>{row.ticket_number}</strong></td>
                          <td>{row.branch_name}</td>
                          <td>{row.department_name} ({row.department_prefix})</td>
                          <td>{row.counter_name}</td>
                          <td><span className={`badge-status-${row.status}`}>{row.status.toUpperCase()}</span></td>
                          <td>{row.priority}</td>
                          <td>{row.call_count}</td>
                          <td className="mono">{formatDateTime(row.issued_at)}</td>
                          <td className="mono"><strong>{formatSeconds(row.wait_duration_seconds)}</strong></td>
                          <td className="mono">{formatSeconds(row.service_duration_seconds)}</td>
                          <td className="col-right">
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={(e) => {
                                e.stopPropagation();
                                setSelectedTicket(row);
                              }}
                            >
                              Audit
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <EmptyState
                  icon={<FileBarChart2 size={24} />}
                  title="No tickets match criteria"
                  text="No ticket lifecycle records matched the selected filters or search term."
                  action={
                    searchQuery ? (
                      <button type="button" className="btn btn-secondary btn-sm" onClick={() => setSearchQuery('')}>
                        Clear Search
                      </button>
                    ) : undefined
                  }
                />
              )
            )}

            {reportType === 'sequence_resets' && (
              sequenceResets.length > 0 ? (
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
                        <th>Previous</th>
                        <th>New Seq</th>
                        <th>Client IP</th>
                      </tr>
                    </thead>
                    <tbody>
                      {sequenceResets.map((row) => (
                        <tr key={row.event_id}>
                          <td><span className="code-pill">{row.event_id.slice(0, 8)}…</span></td>
                          <td>{row.branch_name}</td>
                          <td><Badge variant="amber" size="sm">{row.event_type}</Badge></td>
                          <td className="mono">{formatDateTime(row.occurred_at)}</td>
                          <td className="mono">{row.actor_username} ({row.actor_type})</td>
                          <td>{row.reset_reason}</td>
                          <td>{row.previous_sequence}</td>
                          <td><strong>{row.new_sequence}</strong></td>
                          <td className="mono">{row.client_ip || '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <EmptyState
                  icon={<ShieldCheck size={24} />}
                  title="No sequence resets recorded"
                  text="No administrative ticket sequence reset events occurred in the selected period."
                />
              )
            )}

            {reportType === 'sync_health' && (
              syncHealth.length > 0 ? (
                <div className="table-responsive">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Branch</th>
                        <th>Code</th>
                        <th>Installation</th>
                        <th>Status</th>
                        <th>Connection</th>
                        <th>Last Heartbeat</th>
                        <th>Last Sync</th>
                        <th>Latency</th>
                        <th>Events</th>
                        <th>IP Address</th>
                      </tr>
                    </thead>
                    <tbody>
                      {syncHealth.map((row) => (
                        <tr key={row.installation_id}>
                          <td><strong>{row.branch_name}</strong></td>
                          <td><span className="code-pill">{row.branch_code}</span></td>
                          <td>{row.display_name} ({row.installation_code})</td>
                          <td><Badge variant={row.status === 'active' ? 'green' : 'gray'} size="sm">{row.status}</Badge></td>
                          <td>
                            <Badge variant={row.is_connected ? 'green' : 'red'} dot size="sm">
                              {row.is_connected ? 'CONNECTED' : 'OFFLINE'}
                            </Badge>
                          </td>
                          <td className="mono">{formatDateTime(row.last_heartbeat_at)}</td>
                          <td className="mono">{formatDateTime(row.last_ingested_at)}</td>
                          <td className="mono">{formatSeconds(row.heartbeat_latency_seconds)}</td>
                          <td><strong>{row.events_ingested_period}</strong></td>
                          <td className="mono">{row.last_ip_address || '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <EmptyState
                  icon={<Building2 size={24} />}
                  title="No branch sync telemetry"
                  text="Branch installation sync delivery and heartbeat records appear once nodes connect."
                />
              )
            )}
          </>
        )}

        {(reportType === 'ticket_lifecycle' || reportType === 'sequence_resets') && (
          <div className="pagination-bar">
            <span>Page {page + 1} · {pageSize} records per page</span>
            <div className="pagination-controls">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setPage((p) => Math.max(0, p - 1))}
                disabled={page === 0}
              >
                Previous
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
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
      </section>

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
