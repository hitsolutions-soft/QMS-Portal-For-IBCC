import { useState, useEffect, useCallback, useMemo } from 'react';
import {
  TrendingUp,
  Ticket,
  CheckCircle2,
  Clock,
  RefreshCw,
  Printer,
  AlertCircle,
  AlertTriangle,
  BarChart3,
  ExternalLink,
  ArrowLeft,
  Building2,
} from 'lucide-react';
import type {
  PageId,
  PortalAccess,
  AnalyticsExecutivePayload,
  BranchComparisonRecord,
  DepartmentWorkloadRecord,
  CounterUtilizationRecord,
  BranchMonitoringCard,
} from '../lib/types';
import {
  loadAnalyticsExecutiveSummary,
  loadAnalyticsBranchComparison,
  loadAnalyticsDepartmentWorkload,
  loadAnalyticsCounterUtilization,
  loadBranchMonitoringCards,
} from '../lib/data';
import { addDaysToDateString, formatOperationalDateLabel, getKarachiDateString } from '../lib/operationalDate';
import { usePreferences, WAIT_TARGET_SECONDS } from '../lib/preferences';
import { buildBranchFindings, formatMinutes, networkTotals } from '../lib/insights';
import { StatCard } from '../components/common/StatCard';
import { Badge } from '../components/common/Badge';
import { EmptyState } from '../components/common/EmptyState';
import { PageHeader } from '../components/common/PageHeader';
import { Skeleton, TableSkeleton } from '../components/common/LoadingSkeleton';
import { FindingsList } from '../components/common/FindingsList';
import { BarList, ChartLegend, ColumnChart, DonutChart, LineChart } from '../components/charts/Charts';
import { BranchDetailModal } from '../components/modals/BranchDetailModal';

interface AnalyticsPageProps {
  access: PortalAccess;
  hasGlobalAccess: boolean;
  isDevBypass?: boolean;
  selectedBranchId: string | null;
  onChangeSelectedBranch: (branchId: string | null) => void;
  onOpenBranchInNewTab: (branchId: string, page?: PageId) => void;
}

type DatePreset = 'today' | 'yesterday' | 'last_7_days' | 'last_30_days' | 'this_month' | 'custom';
type CompareMetric = 'volume' | 'wait' | 'completion' | 'target';

function formatSeconds(sec: number | null | undefined): string {
  if (!sec || sec <= 0) return '0s';
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  if (m === 0) return `${s}s`;
  if (m >= 60) return `${Math.floor(m / 60)}h ${m % 60}m`;
  return `${m}m ${s}s`;
}

const pct = (v: number) => `${Math.round(v * 10) / 10}%`;

export function AnalyticsPage({
  access,
  hasGlobalAccess,
  isDevBypass = false,
  selectedBranchId,
  onChangeSelectedBranch,
  onOpenBranchInNewTab,
}: AnalyticsPageProps) {
  const { defaultDateRange } = usePreferences();
  const [datePreset, setDatePreset] = useState<DatePreset>(defaultDateRange);
  const [customStart, setCustomStart] = useState('');
  const [customEnd, setCustomEnd] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [compareMetric, setCompareMetric] = useState<CompareMetric>('volume');

  const [executiveData, setExecutiveData] = useState<AnalyticsExecutivePayload | null>(null);
  const [branchComparison, setBranchComparison] = useState<BranchComparisonRecord[]>([]);
  const [departmentWorkload, setDepartmentWorkload] = useState<DepartmentWorkloadRecord[]>([]);
  const [counterUtilization, setCounterUtilization] = useState<CounterUtilizationRecord[]>([]);
  const [monitoring, setMonitoring] = useState<BranchMonitoringCard[]>([]);
  const [inspectedBranch, setInspectedBranch] = useState<BranchComparisonRecord | null>(null);

  const selectedBranch = useMemo(
    () => (selectedBranchId ? access.branches.find((b) => b.id === selectedBranchId) ?? null : null),
    [access.branches, selectedBranchId]
  );

  const computedDateRange = useMemo(() => {
    const today = getKarachiDateString();
    switch (datePreset) {
      case 'today':
        return { start: today, end: today };
      case 'yesterday': {
        const y = addDaysToDateString(today, -1);
        return { start: y, end: y };
      }
      case 'last_7_days':
        return { start: addDaysToDateString(today, -6), end: today };
      case 'last_30_days':
        return { start: addDaysToDateString(today, -29), end: today };
      case 'this_month':
        return { start: `${today.slice(0, 7)}-01`, end: today };
      default: {
        const start = customStart || today;
        const end = customEnd || today;
        return start <= end ? { start, end } : { start: end, end: start };
      }
    }
  }, [datePreset, customStart, customEnd]);

  const periodLabel = `${formatOperationalDateLabel(computedDateRange.start)} – ${formatOperationalDateLabel(computedDateRange.end)}`;

  const fetchAnalytics = useCallback(async () => {
    if (isDevBypass) {
      setExecutiveData(null);
      setBranchComparison([]);
      setDepartmentWorkload([]);
      setCounterUtilization([]);
      setMonitoring([]);
      setError(null);
      setLoading(false);
      return;
    }

    setLoading(true);
    setError(null);
    const branchParam = selectedBranchId || undefined;
    const { start, end } = computedDateRange;

    try {
      const [execPayload, branches, depts, counters, cards] = await Promise.all([
        loadAnalyticsExecutiveSummary(branchParam, start, end),
        loadAnalyticsBranchComparison(start, end),
        loadAnalyticsDepartmentWorkload(branchParam, start, end),
        loadAnalyticsCounterUtilization(branchParam, start, end),
        loadBranchMonitoringCards().catch(() => [] as BranchMonitoringCard[]),
      ]);
      setExecutiveData(execPayload);
      setBranchComparison(branches);
      setDepartmentWorkload(depts);
      setCounterUtilization(counters);
      setMonitoring(cards);
    } catch (err: unknown) {
      console.error('Failed to load analytics dashboard:', err);
      setError(err instanceof Error ? err.message : 'Failed to load performance analytics.');
    } finally {
      setLoading(false);
    }
  }, [isDevBypass, selectedBranchId, computedDateRange]);

  useEffect(() => {
    void fetchAnalytics();
  }, [fetchAnalytics]);

  const summary = executiveData?.summary;

  // Daily series over the whole range; days without records count as zero.
  const daily = useMemo(() => {
    const byDate = new Map((executiveData?.daily_trends ?? []).map((p) => [p.summary_date, p]));
    const dates: string[] = [];
    for (let d = computedDateRange.start; d <= computedDateRange.end && dates.length < 400; d = addDaysToDateString(d, 1)) {
      dates.push(d);
    }
    return {
      hasData: byDate.size > 0,
      labels: dates.map((d) => formatOperationalDateLabel(d).replace(/, \d{4}$/, '')),
      tooltipLabels: dates.map((d) => formatOperationalDateLabel(d)),
      issued: dates.map((d) => byDate.get(d)?.issued ?? 0),
      completed: dates.map((d) => byDate.get(d)?.completed ?? 0),
      skipped: dates.map((d) => byDate.get(d)?.skipped ?? 0),
      waitMinutes: dates.map((d) => Math.round(((byDate.get(d)?.avg_wait_seconds ?? 0) / 60) * 10) / 10),
    };
  }, [executiveData, computedDateRange]);

  const outcomeSegments = useMemo(() => {
    const issued = summary?.total_issued ?? 0;
    const served = summary?.total_completed ?? 0;
    const skipped = summary?.total_skipped ?? 0;
    const held = summary?.total_held ?? 0;
    const moved = (summary?.total_transferred ?? 0) + (summary?.total_cancelled ?? 0);
    return [
      { key: 'served', label: 'Served', value: served, color: 'var(--series-3)' },
      { key: 'skipped', label: 'Skipped', value: skipped, color: 'var(--series-2)' },
      { key: 'held', label: 'Held', value: held, color: 'var(--series-4)' },
      { key: 'moved', label: 'Transferred / cancelled', value: moved, color: 'var(--series-5)' },
      { key: 'open', label: 'Not completed', value: Math.max(0, issued - served - skipped - held - moved), color: 'var(--viz-neutral)' },
    ];
  }, [summary]);

  const comparisonRows = useMemo(
    () => [...branchComparison].sort((a, b) => b.total_issued - a.total_issued),
    [branchComparison]
  );
  const network = useMemo(() => networkTotals(branchComparison), [branchComparison]);
  const scopedRow = selectedBranchId ? branchComparison.find((r) => r.branch_id === selectedBranchId) ?? null : null;

  const findings = useMemo(() => {
    const rows = selectedBranchId ? branchComparison.filter((r) => r.branch_id === selectedBranchId) : branchComparison;
    const cards = selectedBranchId ? monitoring.filter((m) => m.branch_id === selectedBranchId) : monitoring;
    return buildBranchFindings(rows, cards, periodLabel);
  }, [branchComparison, monitoring, selectedBranchId, periodLabel]);

  // Best / worst per column (only among branches with activity) for the comparison table.
  const extremes = useMemo(() => {
    const active = comparisonRows.filter((r) => r.total_issued > 0);
    if (active.length < 2) return null;
    const by = (fn: (r: BranchComparisonRecord) => number) => {
      const values = active.map(fn);
      return { max: Math.max(...values), min: Math.min(...values) };
    };
    return {
      completion: by((r) => r.completion_rate),
      wait: by((r) => r.avg_wait_seconds),
      target: by((r) => r.sla_compliance_rate),
    };
  }, [comparisonRows]);

  function rankClass(value: number, range: { max: number; min: number } | undefined, higherIsBetter: boolean) {
    if (!range || range.max === range.min) return '';
    if (value === (higherIsBetter ? range.max : range.min)) return 'cell-best';
    if (value === (higherIsBetter ? range.min : range.max)) return 'cell-worst';
    return '';
  }

  const topCounters = useMemo(
    () => counterUtilization.filter((c) => c.tickets_served > 0).sort((a, b) => b.tickets_served - a.tickets_served).slice(0, 8),
    [counterUtilization]
  );

  const showComparison = hasGlobalAccess && comparisonRows.length > 0;

  return (
    <div className="module-container">
      <PageHeader
        icon={<TrendingUp size={20} />}
        title={selectedBranch ? `Analytics — ${selectedBranch.name}` : 'Analytics'}
        subtitle={`Ticket volume, waiting times, branch comparison and recommendations · ${periodLabel}`}
        actions={
          <>
            {selectedBranch && (
              <>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => onChangeSelectedBranch(null)}>
                  <ArrowLeft size={14} /> All branches
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => onOpenBranchInNewTab(selectedBranch.id, 'analytics')}
                >
                  <ExternalLink size={14} /> New tab
                </button>
              </>
            )}
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => window.print()}>
              <Printer size={14} /> Print
            </button>
            <button type="button" className="btn btn-primary btn-sm" onClick={() => void fetchAnalytics()} disabled={loading}>
              <RefreshCw size={14} className={loading ? 'spin' : ''} /> Refresh
            </button>
          </>
        }
      />

      <div className="toolbar-card">
        <div className="analytics-controls-grid">
          <div className="form-group">
            <label htmlFor="analytics-branch-select">Branch</label>
            <select
              id="analytics-branch-select"
              value={selectedBranchId ?? 'all'}
              onChange={(e) => onChangeSelectedBranch(e.target.value === 'all' ? null : e.target.value)}
            >
              <option value="all">All branches ({access.branches.length})</option>
              {access.branches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name} ({b.code})
                </option>
              ))}
            </select>
          </div>

          <div className="form-group">
            <label htmlFor="analytics-date-select">Period</label>
            <select id="analytics-date-select" value={datePreset} onChange={(e) => setDatePreset(e.target.value as DatePreset)}>
              <option value="today">Today</option>
              <option value="yesterday">Yesterday</option>
              <option value="last_7_days">Last 7 days</option>
              <option value="last_30_days">Last 30 days</option>
              <option value="this_month">This month</option>
              <option value="custom">Custom range…</option>
            </select>
          </div>

          {datePreset === 'custom' && (
            <div className="form-group">
              <label>From – to</label>
              <div className="custom-date-inputs">
                <input type="date" value={customStart} onChange={(e) => setCustomStart(e.target.value)} aria-label="Start date" />
                <span>to</span>
                <input type="date" value={customEnd} onChange={(e) => setCustomEnd(e.target.value)} aria-label="End date" />
              </div>
            </div>
          )}
        </div>
      </div>

      {error && (
        <div className="notice-banner notice-error" role="alert">
          <AlertCircle size={16} />
          <span className="notice-error-body">{error}</span>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void fetchAnalytics()}>
            Retry
          </button>
        </div>
      )}

      <div className="metric-grid">
        <StatCard
          label="Tickets printed"
          value={(summary?.total_issued ?? 0).toLocaleString('en-US')}
          detail={`${summary?.total_called ?? 0} called · ${summary?.total_skipped ?? 0} skipped`}
          icon={<Ticket size={16} />}
          trend={daily.hasData ? daily.issued : undefined}
        />
        <StatCard
          label="Tickets served"
          value={(summary?.total_completed ?? 0).toLocaleString('en-US')}
          detail={`${summary?.completion_rate ?? 0}% of printed tickets`}
          icon={<CheckCircle2 size={16} />}
          trend={daily.hasData ? daily.completed : undefined}
          trendColor="var(--series-3)"
        />
        <StatCard
          label="Average wait"
          value={formatSeconds(summary?.avg_wait_seconds)}
          detail={`Median ${formatSeconds(summary?.p50_wait_seconds)} · 90th percentile ${formatSeconds(summary?.p90_wait_seconds)}`}
          icon={<Clock size={16} />}
          accent={(summary?.avg_wait_seconds ?? 0) > WAIT_TARGET_SECONDS ? 'amber' : 'none'}
        />
        <StatCard
          label="Within 15-min target"
          value={`${summary?.sla_compliance_rate ?? 100}%`}
          detail={`${summary?.sla_breach_count ?? 0} visitors waited longer than 15 min`}
          icon={<AlertTriangle size={16} />}
          tone={(summary?.sla_breach_count ?? 0) > 0 ? 'red' : 'slate'}
          accent={(summary?.sla_compliance_rate ?? 100) < 90 ? 'red' : 'none'}
        />
      </div>

      {/* Trends */}
      <div className="viz-grid-2 even">
        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>Daily Ticket Volume</h2>
              <p>Printed, served and skipped tickets per day</p>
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
            {loading ? (
              <Skeleton height="230px" borderRadius="8px" />
            ) : !daily.hasData ? (
              <EmptyState icon={<BarChart3 size={22} />} title="No ticket activity in this period" text="Choose a longer period or another branch." compact />
            ) : (
              <LineChart
                labels={daily.labels}
                tooltipLabels={daily.tooltipLabels}
                series={[
                  { key: 'issued', name: 'Printed', color: 'var(--series-1)', values: daily.issued },
                  { key: 'completed', name: 'Served', color: 'var(--series-3)', values: daily.completed },
                  { key: 'skipped', name: 'Skipped', color: 'var(--series-2)', values: daily.skipped },
                ]}
                ariaLabel="Daily printed, served and skipped tickets"
              />
            )}
          </div>
        </section>

        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>Average Wait per Day</h2>
              <p>Minutes from ticket print to call, against the 15-minute service target</p>
            </div>
          </div>
          <div className="panel-body">
            {loading ? (
              <Skeleton height="230px" borderRadius="8px" />
            ) : !daily.hasData ? (
              <EmptyState icon={<Clock size={22} />} title="No waiting-time data" text="Waiting times appear once tickets are called." compact />
            ) : (
              <LineChart
                labels={daily.labels}
                tooltipLabels={daily.tooltipLabels}
                series={[{ key: 'wait', name: 'Average wait', color: 'var(--series-5)', values: daily.waitMinutes }]}
                valueFormat={(v) => `${v} min`}
                area={false}
                reference={{ value: WAIT_TARGET_SECONDS / 60, label: 'Target 15 min' }}
                ariaLabel="Average wait in minutes per day"
              />
            )}
          </div>
        </section>
      </div>

      {/* Branch comparison */}
      {showComparison && !selectedBranch && (
        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>Branch Comparison</h2>
              <p>How each branch performed in the selected period. Select a branch to see its own analytics.</p>
            </div>
            <div className="segmented" role="group" aria-label="Comparison measure">
              {(
                [
                  ['volume', 'Volume'],
                  ['wait', 'Average wait'],
                  ['completion', 'Completion'],
                  ['target', 'Within target'],
                ] as Array<[CompareMetric, string]>
              ).map(([key, label]) => (
                <button key={key} type="button" className={compareMetric === key ? 'active' : ''} onClick={() => setCompareMetric(key)}>
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div className="panel-body">
            {loading ? (
              <Skeleton height="240px" borderRadius="8px" />
            ) : compareMetric === 'volume' ? (
              <>
                <ChartLegend
                  items={[
                    { name: 'Printed', color: 'var(--series-1)' },
                    { name: 'Served', color: 'var(--series-3)' },
                    { name: 'Skipped', color: 'var(--series-2)' },
                  ]}
                />
                <ColumnChart
                  categories={comparisonRows.map((r) => r.branch_name)}
                  series={[
                    { key: 'issued', name: 'Printed', color: 'var(--series-1)', values: comparisonRows.map((r) => r.total_issued) },
                    { key: 'completed', name: 'Served', color: 'var(--series-3)', values: comparisonRows.map((r) => r.total_completed) },
                    { key: 'skipped', name: 'Skipped', color: 'var(--series-2)', values: comparisonRows.map((r) => r.total_skipped) },
                  ]}
                  onSelectCategory={(i) => onChangeSelectedBranch(comparisonRows[i].branch_id)}
                  ariaLabel="Printed, served and skipped tickets by branch"
                />
              </>
            ) : compareMetric === 'wait' ? (
              <BarList
                rows={[...comparisonRows]
                  .filter((r) => r.total_issued > 0)
                  .sort((a, b) => b.avg_wait_seconds - a.avg_wait_seconds)
                  .map((r) => ({
                    key: r.branch_id,
                    label: r.branch_name,
                    sublabel: `90th percentile ${formatMinutes(r.p90_wait_seconds)}`,
                    value: Math.round((r.avg_wait_seconds / 60) * 10) / 10,
                    color: r.avg_wait_seconds > WAIT_TARGET_SECONDS ? 'var(--status-critical)' : 'var(--series-1)',
                  }))}
                valueFormat={(v) => `${v} min`}
                reference={{ value: WAIT_TARGET_SECONDS / 60, label: '15-minute service target' }}
                emptyText="No branch recorded waiting times in this period."
                onSelect={onChangeSelectedBranch}
              />
            ) : compareMetric === 'completion' ? (
              <BarList
                rows={[...comparisonRows]
                  .filter((r) => r.total_issued > 0)
                  .sort((a, b) => b.completion_rate - a.completion_rate)
                  .map((r) => ({
                    key: r.branch_id,
                    label: r.branch_name,
                    sublabel: `${r.total_completed} of ${r.total_issued} served`,
                    value: r.completion_rate,
                    color: r.completion_rate < 80 ? 'var(--status-serious)' : 'var(--series-3)',
                  }))}
                max={100}
                valueFormat={pct}
                reference={{ value: 80, label: '80% completion benchmark' }}
                emptyText="No branch printed tickets in this period."
                onSelect={onChangeSelectedBranch}
              />
            ) : (
              <BarList
                rows={[...comparisonRows]
                  .filter((r) => r.total_issued > 0)
                  .sort((a, b) => b.sla_compliance_rate - a.sla_compliance_rate)
                  .map((r) => ({
                    key: r.branch_id,
                    label: r.branch_name,
                    sublabel: `${r.sla_breach_count} waited over 15 min`,
                    value: r.sla_compliance_rate,
                    color: r.sla_compliance_rate < 90 ? 'var(--status-serious)' : 'var(--series-1)',
                  }))}
                max={100}
                valueFormat={pct}
                reference={{ value: 90, label: '90% of visitors within target' }}
                emptyText="No branch recorded waiting times in this period."
                onSelect={onChangeSelectedBranch}
              />
            )}
          </div>

          <div className="table-wrap" style={{ borderTop: '1px solid var(--border-light)' }}>
            <table>
              <thead>
                <tr>
                  <th style={{ width: 48 }}>#</th>
                  <th>Branch</th>
                  <th className="col-right">Printed</th>
                  <th className="col-right">Served</th>
                  <th className="col-right">Skipped</th>
                  <th className="col-right">Completion</th>
                  <th className="col-right">Avg wait</th>
                  <th className="col-right">Within target</th>
                  <th className="col-right">Counters</th>
                  <th>Peak hour</th>
                  <th className="col-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {comparisonRows.map((row, idx) => (
                  <tr key={row.branch_id} className="clickable-row" onClick={() => onChangeSelectedBranch(row.branch_id)}>
                    <td>
                      <span className="rank-num">{idx + 1}</span>
                    </td>
                    <td>
                      <strong>{row.branch_name}</strong>
                      <span className="sub-id">
                        <span className="mono">{row.branch_code}</span>
                      </span>
                    </td>
                    <td className="col-right">
                      <strong>{row.total_issued}</strong>
                      <span className="sub-id">
                        {network.issued > 0 ? `${Math.round((row.total_issued / network.issued) * 100)}% of network` : '—'}
                      </span>
                    </td>
                    <td className="col-right">{row.total_completed}</td>
                    <td className="col-right">{row.total_skipped}</td>
                    <td className={`col-right ${row.total_issued > 0 ? rankClass(row.completion_rate, extremes?.completion, true) : ''}`}>
                      {row.total_issued > 0 ? `${row.completion_rate}%` : '—'}
                    </td>
                    <td className={`col-right ${row.total_issued > 0 ? rankClass(row.avg_wait_seconds, extremes?.wait, false) : ''}`}>
                      {row.total_issued > 0 ? formatSeconds(row.avg_wait_seconds) : '—'}
                    </td>
                    <td className={`col-right ${row.total_issued > 0 ? rankClass(row.sla_compliance_rate, extremes?.target, true) : ''}`}>
                      {row.total_issued > 0 ? `${row.sla_compliance_rate}%` : '—'}
                    </td>
                    <td className="col-right">{row.active_counters}</td>
                    <td>{row.peak_hour && row.peak_hour !== 'N/A' ? row.peak_hour : '—'}</td>
                    <td className="col-right">
                      <div className="table-actions">
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={(e) => {
                            e.stopPropagation();
                            setInspectedBranch(row);
                          }}
                        >
                          Live status
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={(e) => {
                            e.stopPropagation();
                            onOpenBranchInNewTab(row.branch_id, 'analytics');
                          }}
                          title={`Open ${row.branch_name} analytics in a new tab`}
                        >
                          <ExternalLink size={12} />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
                <tr className="network-row">
                  <td />
                  <td>All branches</td>
                  <td className="col-right">{network.issued}</td>
                  <td className="col-right">{network.completed}</td>
                  <td className="col-right">{network.skipped}</td>
                  <td className="col-right">{network.issued > 0 ? `${network.completionRate}%` : '—'}</td>
                  <td className="col-right">{network.completed > 0 ? formatSeconds(network.avgWaitSeconds) : '—'}</td>
                  <td className="col-right">{summary ? `${summary.sla_compliance_rate}%` : '—'}</td>
                  <td className="col-right">{comparisonRows.reduce((s, r) => s + r.active_counters, 0)}</td>
                  <td />
                  <td />
                </tr>
              </tbody>
            </table>
          </div>
          <div className="panel-footnote">
            <span>
              Green marks the best and red the weakest branch for each measure, among branches with activity. Network average wait is weighted by tickets served.
            </span>
          </div>
        </section>
      )}

      {/* Selected branch versus the network */}
      {selectedBranch && scopedRow && branchComparison.length > 1 && (
        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>{selectedBranch.name} Compared with the Network</h2>
              <p>This branch against all branches combined for the same period</p>
            </div>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Measure</th>
                  <th className="col-right">{selectedBranch.name}</th>
                  <th className="col-right">All branches</th>
                  <th>Assessment</th>
                </tr>
              </thead>
              <tbody>
                {[
                  {
                    label: 'Share of tickets printed',
                    branch: network.issued > 0 ? `${Math.round((scopedRow.total_issued / network.issued) * 100)}%` : '—',
                    net: '100%',
                    verdict: `${scopedRow.total_issued} of ${network.issued} tickets`,
                    tone: '',
                  },
                  {
                    label: 'Completion rate',
                    branch: `${scopedRow.completion_rate}%`,
                    net: `${network.completionRate}%`,
                    verdict: scopedRow.completion_rate >= network.completionRate ? 'At or above network' : 'Below network',
                    tone: scopedRow.completion_rate >= network.completionRate ? 'cell-best' : 'cell-worst',
                  },
                  {
                    label: 'Average wait',
                    branch: formatSeconds(scopedRow.avg_wait_seconds),
                    net: formatSeconds(network.avgWaitSeconds),
                    verdict: scopedRow.avg_wait_seconds <= network.avgWaitSeconds ? 'Shorter than network' : 'Longer than network',
                    tone: scopedRow.avg_wait_seconds <= network.avgWaitSeconds ? 'cell-best' : 'cell-worst',
                  },
                  {
                    label: '90th percentile wait',
                    branch: formatSeconds(scopedRow.p90_wait_seconds),
                    net: '—',
                    verdict: scopedRow.p90_wait_seconds <= WAIT_TARGET_SECONDS ? 'Within 15-min target' : 'Above 15-min target',
                    tone: scopedRow.p90_wait_seconds <= WAIT_TARGET_SECONDS ? 'cell-best' : 'cell-worst',
                  },
                  {
                    label: 'Average service time',
                    branch: formatSeconds(scopedRow.avg_service_seconds),
                    net: '—',
                    verdict: `Peak hour ${scopedRow.peak_hour || '—'}`,
                    tone: '',
                  },
                ].map((m) => (
                  <tr key={m.label}>
                    <td>
                      <strong>{m.label}</strong>
                    </td>
                    <td className="col-right">{m.branch}</td>
                    <td className="col-right">{m.net}</td>
                    <td className={m.tone}>{m.verdict}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* Findings & recommendations */}
      {(hasGlobalAccess || selectedBranch) && (
        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>Findings &amp; Recommendations</h2>
              <p>
                Based on waiting times, completion rates and connectivity for {selectedBranch ? selectedBranch.name : 'all branches'} ·{' '}
                {periodLabel}
              </p>
            </div>
            {!loading && findings.length > 0 && (
              <Badge variant="gray" size="sm">{`${findings.length} item${findings.length === 1 ? '' : 's'}`}</Badge>
            )}
          </div>
          {loading ? (
            <TableSkeleton rows={3} cols={1} />
          ) : (
            <FindingsList
              findings={findings}
              emptyText="No service issues found for this period: waiting times, completion rates and connectivity are within standards."
              onOpenBranch={selectedBranch ? undefined : (id) => onChangeSelectedBranch(id)}
            />
          )}
        </section>
      )}

      {/* Outcomes, departments, counters */}
      <div className="viz-grid-3">
        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>Ticket Outcomes</h2>
              <p>What happened to printed tickets</p>
            </div>
          </div>
          <div className="panel-body">
            {loading ? (
              <Skeleton height="150px" borderRadius="8px" />
            ) : (
              <DonutChart
                segments={outcomeSegments}
                centerValue={(summary?.total_issued ?? 0).toLocaleString('en-US')}
                centerLabel="printed"
                size={132}
                ariaLabel="Ticket outcomes"
              />
            )}
          </div>
        </section>

        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>Department Workload</h2>
              <p>Tickets printed per service department</p>
            </div>
          </div>
          <div className="panel-body">
            {loading ? (
              <TableSkeleton rows={3} cols={2} />
            ) : (
              <BarList
                rows={departmentWorkload.filter((d) => d.total_issued > 0).slice(0, 8).map((d) => ({
                  key: `${d.branch_id}-${d.department_id}`,
                  label: d.department_name,
                  sublabel: selectedBranch ? `${d.completion_rate}% served` : d.branch_name,
                  value: d.total_issued,
                }))}
                emptyText="No department activity in this period."
              />
            )}
          </div>
        </section>

        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>Counter Output</h2>
              <p>Tickets served by the busiest counters</p>
            </div>
          </div>
          <div className="panel-body">
            {loading ? (
              <TableSkeleton rows={3} cols={2} />
            ) : (
              <BarList
                rows={topCounters.map((c) => ({
                  key: c.counter_id,
                  label: `${c.counter_name}`,
                  sublabel: `${selectedBranch ? c.operator_username || 'Unassigned' : c.branch_name} · ${formatSeconds(c.avg_service_seconds)} avg`,
                  value: c.tickets_served,
                  color: 'var(--series-3)',
                }))}
                emptyText="No counter activity in this period."
              />
            )}
          </div>
        </section>
      </div>

      {!hasGlobalAccess && !selectedBranch && (
        <div className="notice-banner notice-info">
          <Building2 size={16} />
          <span>Select one of your branches above to see branch-level findings and its comparison with the network.</span>
        </div>
      )}

      {inspectedBranch && (
        <BranchDetailModal branch={inspectedBranch as unknown as BranchMonitoringCard} onClose={() => setInspectedBranch(null)} />
      )}
    </div>
  );
}
