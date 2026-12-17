import { useState, useEffect, useCallback, useMemo } from 'react';
import {
  TrendingUp,
  Building2,
  CheckCircle2,
  Clock,
  RefreshCw,
  Printer,
  AlertCircle,
  AlertTriangle,
  Layers,
  Monitor,
  BarChart3,
  ExternalLink,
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
} from '../lib/data';
import { StatCard } from '../components/common/StatCard';
import { Badge } from '../components/common/Badge';
import { EmptyState } from '../components/common/EmptyState';
import { PageHeader } from '../components/common/PageHeader';
import { Skeleton, TableSkeleton } from '../components/common/LoadingSkeleton';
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

function formatSeconds(sec: number | null | undefined): string {
  if (sec === null || sec === undefined) return '0s';
  if (sec <= 0) return '0s';
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  if (m === 0) return `${s}s`;
  return `${m}m ${s}s`;
}

function buildSmoothPath(points: Array<{ x: number; y: number }>): string {
  if (points.length === 0) return '';
  if (points.length === 1) return `M ${points[0].x} ${points[0].y}`;
  let d = `M ${points[0].x} ${points[0].y}`;
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[i];
    const p1 = points[i + 1];
    const cx = (p0.x + p1.x) / 2;
    d += ` C ${cx} ${p0.y}, ${cx} ${p1.y}, ${p1.x} ${p1.y}`;
  }
  return d;
}

export function AnalyticsPage({
  access,
  hasGlobalAccess,
  isDevBypass = false,
  selectedBranchId,
  onChangeSelectedBranch,
  onOpenBranchInNewTab,
}: AnalyticsPageProps) {
  const [datePreset, setDatePreset] = useState<DatePreset>('last_30_days');
  const [customStart, setCustomStart] = useState('');
  const [customEnd, setCustomEnd] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [executiveData, setExecutiveData] = useState<AnalyticsExecutivePayload | null>(null);
  const [branchComparison, setBranchComparison] = useState<BranchComparisonRecord[]>([]);
  const [departmentWorkload, setDepartmentWorkload] = useState<DepartmentWorkloadRecord[]>([]);
  const [counterUtilization, setCounterUtilization] = useState<CounterUtilizationRecord[]>([]);
  const [inspectedBranch, setInspectedBranch] = useState<BranchComparisonRecord | null>(null);

  const selectedBranch = useMemo(
    () => (selectedBranchId ? access.branches.find((b) => b.id === selectedBranchId) ?? null : null),
    [access.branches, selectedBranchId]
  );

  const computedDateRange = useMemo(() => {
    const now = new Date();
    const pktNow = new Date(now.getTime() + (5 * 60 - now.getTimezoneOffset()) * 60000);
    const fmt = (d: Date) => d.toISOString().split('T')[0];
    const todayStr = fmt(pktNow);

    if (datePreset === 'today') return { start: todayStr, end: todayStr };
    if (datePreset === 'yesterday') {
      const y = new Date(pktNow);
      y.setDate(y.getDate() - 1);
      const yStr = fmt(y);
      return { start: yStr, end: yStr };
    }
    if (datePreset === 'last_7_days') {
      const past = new Date(pktNow);
      past.setDate(past.getDate() - 6);
      return { start: fmt(past), end: todayStr };
    }
    if (datePreset === 'last_30_days') {
      const past = new Date(pktNow);
      past.setDate(past.getDate() - 29);
      return { start: fmt(past), end: todayStr };
    }
    if (datePreset === 'this_month') {
      const startOfMonth = new Date(pktNow.getFullYear(), pktNow.getMonth(), 1);
      return { start: fmt(startOfMonth), end: todayStr };
    }
    return {
      start: customStart || todayStr,
      end: customEnd || todayStr,
    };
  }, [datePreset, customStart, customEnd]);

  const fetchAnalytics = useCallback(async () => {
    if (isDevBypass) {
      setExecutiveData(null);
      setBranchComparison([]);
      setDepartmentWorkload([]);
      setCounterUtilization([]);
      setError(null);
      setLoading(false);
      return;
    }

    setLoading(true);
    setError(null);
    const branchParam = selectedBranchId || undefined;
    const { start, end } = computedDateRange;

    try {
      const [execPayload, branches, depts, counters] = await Promise.all([
        loadAnalyticsExecutiveSummary(branchParam, start, end),
        loadAnalyticsBranchComparison(start, end),
        loadAnalyticsDepartmentWorkload(branchParam, start, end),
        loadAnalyticsCounterUtilization(branchParam, start, end),
      ]);
      setExecutiveData(execPayload);
      setBranchComparison(branches);
      setDepartmentWorkload(depts);
      setCounterUtilization(counters);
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

  // Smooth SVG trend chart data
  const trendChart = useMemo(() => {
    const width = 640;
    const height = 225;
    const padLeft = 46;
    const padRight = 22;
    const padTop = 18;
    const padBottom = 34;
    const plotW = width - padLeft - padRight;
    const plotH = height - padTop - padBottom;

    const raw = executiveData?.daily_trends ?? [];
    const series = raw.slice(-14);
    const maxVal = Math.max(4, ...series.map((p) => Math.max(p.issued, p.completed)));
    const yMax = Math.ceil(maxVal / 4) * 4;
    const yTicks = [0, Math.round(yMax * 0.25), Math.round(yMax * 0.5), Math.round(yMax * 0.75), yMax];

    const coords = series.map((pt, idx) => {
      const x =
        series.length === 1
          ? padLeft + plotW / 2
          : padLeft + (idx / (series.length - 1)) * plotW;
      return {
        label: pt.summary_date.slice(5),
        issued: pt.issued,
        completed: pt.completed,
        avgWait: pt.avg_wait_seconds,
        x,
        yIssued: padTop + plotH - (pt.issued / yMax) * plotH,
        yCompleted: padTop + plotH - (pt.completed / yMax) * plotH,
      };
    });

    const lineIssued = buildSmoothPath(coords.map((c) => ({ x: c.x, y: c.yIssued })));
    const lineCompleted = buildSmoothPath(coords.map((c) => ({ x: c.x, y: c.yCompleted })));
    const baselineY = padTop + plotH;
    const areaIssued =
      coords.length > 1
        ? `${lineIssued} L ${coords[coords.length - 1].x} ${baselineY} L ${coords[0].x} ${baselineY} Z`
        : '';

    return { width, height, padLeft, padRight, padTop, plotH, yMax, yTicks, coords, lineIssued, lineCompleted, areaIssued };
  }, [executiveData]);

  // Disposition breakdown horizontal bars
  const disposition = useMemo(() => {
    const completed = summary?.total_completed ?? 0;
    const transferred = summary?.total_transferred ?? 0;
    const held = summary?.total_held ?? 0;
    const skipped = summary?.total_skipped ?? 0;
    const cancelled = summary?.total_cancelled ?? 0;
    const max = Math.max(1, completed, transferred, held, skipped, cancelled);
    return {
      total: summary?.total_issued ?? 0,
      max,
      items: [
        { label: 'Completed', count: completed, tone: 'green' as const },
        { label: 'Transferred', count: transferred, tone: 'sky' as const },
        { label: 'Held', count: held, tone: 'amber' as const },
        { label: 'Skipped', count: skipped, tone: 'slate' as const },
        { label: 'Cancelled', count: cancelled, tone: 'red' as const },
      ],
    };
  }, [summary]);

  const topCounters = useMemo(
    () => [...counterUtilization].sort((a, b) => b.tickets_served - a.tickets_served).slice(0, 6),
    [counterUtilization]
  );

  return (
    <div className="module-container">
      <PageHeader
        icon={<TrendingUp size={20} />}
        title={selectedBranch ? `Analytics — ${selectedBranch.name}` : 'Analytics'}
        subtitle="Branch ticket volume, wait times, and service counter output"
        actions={
          <>
            {selectedBranch && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => onOpenBranchInNewTab(selectedBranch.id, 'analytics')}
              >
                <ExternalLink size={14} /> Open in New Tab
              </button>
            )}
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => window.print()}>
              <Printer size={14} /> Print
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => void fetchAnalytics()}
              disabled={loading}
            >
              <RefreshCw size={14} className={loading ? 'spin' : ''} /> Refresh
            </button>
          </>
        }
      />

      {/* Filter Strip */}
      <div className="toolbar-card">
        <div className="analytics-controls-grid">
          <div className="form-group">
            <label htmlFor="analytics-branch-select">Branch Scope</label>
            <select
              id="analytics-branch-select"
              value={selectedBranchId ?? 'all'}
              onChange={(e) => onChangeSelectedBranch(e.target.value === 'all' ? null : e.target.value)}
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
            <label htmlFor="analytics-date-select">Date Range</label>
            <select
              id="analytics-date-select"
              value={datePreset}
              onChange={(e) => setDatePreset(e.target.value as DatePreset)}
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
        </div>

        <div className="toolbar-right" style={{ alignSelf: 'flex-end' }}>
          <span className="record-count analytics-date-range-pill">
            {computedDateRange.start} → {computedDateRange.end}
          </span>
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

      {/* 4-Card Executive KPI Strip */}
      <div className="metric-grid">
        <StatCard
          label="Printed Tickets"
          value={String(summary?.total_issued ?? 0)}
          detail={`${summary?.total_called ?? 0} called · ${summary?.total_skipped ?? 0} skipped`}
          icon={<Building2 size={18} />}
          tone="blue"
          accent="blue"
        />
        <StatCard
          label="Served Tickets"
          value={String(summary?.total_completed ?? 0)}
          detail={`${summary?.completion_rate ?? 0}% completion rate`}
          icon={<CheckCircle2 size={18} />}
          tone="green"
        />
        <StatCard
          label="Avg Wait Time"
          value={formatSeconds(summary?.avg_wait_seconds)}
          detail={`Median (P50): ${formatSeconds(summary?.p50_wait_seconds)} · P90: ${formatSeconds(summary?.p90_wait_seconds)}`}
          icon={<Clock size={18} />}
          tone="amber"
        />
        <StatCard
          label="Exceeded 15-Min Target"
          value={String(summary?.sla_breach_count ?? 0)}
          detail={`${summary?.sla_compliance_rate ?? 100}% within 15-min target`}
          icon={<AlertTriangle size={18} />}
          tone={(summary?.sla_breach_count ?? 0) > 0 ? 'red' : 'slate'}
          accent={(summary?.sla_breach_count ?? 0) > 0 ? 'red' : 'none'}
        />
      </div>

      {/* Prominent Full-Width Branch Performance Comparison (All Branches scope) */}
      {!selectedBranch && hasGlobalAccess && (
        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>Branch Performance Comparison</h2>
              <p>Ticket volume, completion rate, and average wait time across branches</p>
            </div>
            <Badge variant="gray" size="sm">{branchComparison.length} BRANCHES</Badge>
          </div>

          {loading ? (
            <TableSkeleton rows={3} cols={6} />
          ) : branchComparison.length === 0 ? (
            <EmptyState
              icon={<Building2 size={22} />}
              title="No branch metrics recorded"
              text="Branch performance data appears once daily ticket summaries are available."
              compact
            />
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Branch</th>
                    <th>Branch Code</th>
                    <th>Printed</th>
                    <th>Served</th>
                    <th>Completion</th>
                    <th>Avg Wait</th>
                    <th>Peak Hour</th>
                    <th className="col-right">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {branchComparison.map((row) => (
                    <tr
                      key={row.branch_id}
                      className="clickable-row"
                      onClick={() => setInspectedBranch(row)}
                    >
                      <td><strong>{row.branch_name}</strong></td>
                      <td>
                        <span className="code-pill" title={row.branch_code}>{row.branch_code}</span>
                      </td>
                      <td>{row.total_issued}</td>
                      <td><span className="badge-status-completed">{row.total_completed}</span></td>
                      <td>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <div className="hbar-track" style={{ width: 64, height: 8 }}>
                            <div className="hbar-fill green" style={{ width: `${Math.min(100, row.completion_rate)}%` }} />
                          </div>
                          <strong>{row.completion_rate}%</strong>
                        </div>
                      </td>
                      <td className="mono">{formatSeconds(row.avg_wait_seconds)}</td>
                      <td><Badge variant="gray" size="sm">{row.peak_hour}</Badge></td>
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
                            Inspect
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
                            <ExternalLink size={12} /> New Tab
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {/* Clean 2-Column Operational Analytics Grid */}
      <div className="dashboard-bento">
        <div className="bento-col">
          {/* Daily Ticket Volume Trend */}
          <section className="panel">
            <div className="panel-heading">
              <div>
                <h2>Daily Ticket Volume</h2>
                <p>Printed and served ticket trend over the selected date range</p>
              </div>
              <div className="chart-legend">
                <span className="legend-item">
                  <span className="legend-swatch" style={{ background: 'var(--chart-issued)' }} />
                  Printed
                </span>
                <span className="legend-item">
                  <span className="legend-swatch" style={{ background: 'var(--chart-completed)' }} />
                  Served
                </span>
              </div>
            </div>

            <div className="chart-panel-body">
              {loading ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: '12px 0' }}>
                  <Skeleton height="175px" borderRadius="10px" />
                  <Skeleton height="14px" width="40%" />
                </div>
              ) : trendChart.coords.length === 0 ? (
                <EmptyState
                  icon={<BarChart3 size={22} />}
                  title="No daily volume data in range"
                  text="Select a broader date range to view daily ticket volume trends."
                  compact
                />
              ) : (
                <div className="trend-chart-wrap">
                  <svg
                    className="trend-chart-svg"
                    viewBox={`0 0 ${trendChart.width} ${trendChart.height}`}
                    role="img"
                    aria-label="Daily ticket volume trend"
                  >
                    <defs>
                      <linearGradient id="analyticsAreaFill" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopOpacity="0.22" style={{ stopColor: 'var(--chart-issued)' }} />
                        <stop offset="100%" stopOpacity="0.01" style={{ stopColor: 'var(--chart-issued)' }} />
                      </linearGradient>
                    </defs>

                    {trendChart.yTicks.map((tick) => {
                      const y =
                        trendChart.padTop +
                        trendChart.plotH -
                        (tick / trendChart.yMax) * trendChart.plotH;
                      return (
                        <g key={tick}>
                          <line
                            x1={trendChart.padLeft}
                            y1={y}
                            x2={trendChart.width - trendChart.padRight}
                            y2={y}
                            strokeDasharray={tick === 0 ? undefined : '4 4'}
                            style={{ stroke: tick === 0 ? 'var(--chart-grid-strong)' : 'var(--chart-grid)' }}
                          />
                          <text
                            x={trendChart.padLeft - 8}
                            y={y + 4}
                            textAnchor="end"
                            fontSize="10.5"
                            style={{ fill: 'var(--chart-label)' }}
                          >
                            {tick}
                          </text>
                        </g>
                      );
                    })}

                    {trendChart.areaIssued && (
                      <path d={trendChart.areaIssued} fill="url(#analyticsAreaFill)" />
                    )}

                    {trendChart.lineIssued && (
                      <path
                        d={trendChart.lineIssued}
                        fill="none"
                        strokeWidth="2.25"
                        strokeLinecap="round"
                        style={{ stroke: 'var(--chart-issued)' }}
                      />
                    )}

                    {trendChart.lineCompleted && (
                      <path
                        d={trendChart.lineCompleted}
                        fill="none"
                        strokeWidth="2"
                        strokeDasharray="5 4"
                        strokeLinecap="round"
                        style={{ stroke: 'var(--chart-completed)' }}
                      />
                    )}

                    {trendChart.coords.map((pt, i) => {
                      const showLabel = trendChart.coords.length <= 8 || i % 2 === 0 || i === trendChart.coords.length - 1;
                      return (
                        <g key={pt.label}>
                          <circle cx={pt.x} cy={pt.yIssued} r="3.2" strokeWidth="1.5" style={{ fill: 'var(--chart-issued)', stroke: 'var(--chart-point-ring)' }}>
                            <title>{`${pt.label}: ${pt.issued} printed, ${pt.completed} served, avg wait ${formatSeconds(pt.avgWait)}`}</title>
                          </circle>
                          <circle cx={pt.x} cy={pt.yCompleted} r="2.6" strokeWidth="1.4" style={{ fill: 'var(--chart-completed)', stroke: 'var(--chart-point-ring)' }} />
                          {showLabel && (
                            <text
                              x={pt.x}
                              y={trendChart.height - 8}
                              textAnchor="middle"
                              fontSize="10.5"
                              style={{ fill: 'var(--chart-label)' }}
                            >
                              {pt.label}
                            </text>
                          )}
                        </g>
                      );
                    })}
                  </svg>
                </div>
              )}
            </div>
          </section>

          {/* Department Workload (only shown when department breakdown data is present or loading) */}
          {(loading || departmentWorkload.length > 0) && (
            <section className="panel">
              <div className="panel-heading">
                <div>
                  <h2>Department Workload</h2>
                  <p>Share of ticket volume by service department</p>
                </div>
                <Layers size={16} className="text-muted" />
              </div>

              {loading ? (
                <TableSkeleton rows={3} cols={2} />
              ) : (
                <div className="hbar-list">
                  {departmentWorkload.slice(0, 8).map((dept) => (
                    <div className="hbar-row hbar-row-wide" key={`${dept.branch_id}-${dept.department_id}`}>
                      <span className="hbar-label" title={`${dept.department_name} (${dept.branch_name})`}>
                        {dept.department_name}
                      </span>
                      <div className="hbar-track">
                        <div
                          className="hbar-fill sky"
                          style={{ width: `${Math.min(100, Math.max(4, dept.workload_percentage))}%` }}
                        />
                      </div>
                      <span className="hbar-value">{dept.workload_percentage}% ({dept.total_issued})</span>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}
        </div>

        {/* Right Analytics Column */}
        <div className="bento-col">
          {/* Ticket Outcomes */}
          <section className="panel">
            <div className="panel-heading">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <BarChart3 size={16} style={{ color: 'var(--accent-primary)' }} />
                <h2>Ticket Outcomes</h2>
              </div>
              <span className="record-count">{disposition.total} PRINTED</span>
            </div>

            <div className="hbar-list">
              {disposition.items.map((item) => {
                const widthPct = item.count > 0 ? Math.max(6, Math.round((item.count / disposition.max) * 100)) : 0;
                return (
                  <div className="hbar-row" key={item.label}>
                    <span className="hbar-label">{item.label === 'Completed' ? 'Served' : item.label}</span>
                    <div className="hbar-track">
                      <div className={`hbar-fill ${item.tone}`} style={{ width: `${widthPct}%` }} />
                    </div>
                    <span className="hbar-value">{item.count}</span>
                  </div>
                );
              })}
            </div>
          </section>

          {/* Top Counter Output */}
          <section className="panel">
            <div className="panel-heading">
              <div>
                <h2>Top Counter Output</h2>
                <p>Highest-volume service counters in range</p>
              </div>
              <Monitor size={16} className="text-muted" />
            </div>

            {loading ? (
              <TableSkeleton rows={4} cols={2} />
            ) : topCounters.length === 0 ? (
              <EmptyState
                icon={<Monitor size={22} />}
                title="No counter activity yet"
                text="Counter service totals appear once operators serve tickets."
                compact
              />
            ) : (
              <div className="settings-table-wrap">
                {topCounters.map((c) => (
                  <div className="setting-row" key={c.counter_id}>
                    <div>
                      <strong>#{c.counter_number} · {c.counter_name}</strong>
                      <span>{c.branch_name}</span>
                    </div>
                    <div style={{ textAlign: 'right' }}>
                      <strong style={{ color: 'var(--accent-primary)' }}>{c.tickets_served} served</strong>
                      <span className="mono">{formatSeconds(c.avg_service_seconds)} avg</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      </div>

      {inspectedBranch && (
        <BranchDetailModal
          branch={inspectedBranch as unknown as BranchMonitoringCard}
          onClose={() => setInspectedBranch(null)}
        />
      )}
    </div>
  );
}
