import { Fragment, useState, useMemo, useEffect } from 'react';
import {
  ScrollText,
  ShieldCheck,
  Filter,
  FileSpreadsheet,
  Download,
  Eye,
  LockKeyhole,
  CheckCircle2,
  AlertTriangle,
  CalendarDays,
} from 'lucide-react';
import type { AuditLog, Branch, PortalUser } from '../lib/types';
import { getKarachiDateString, addDaysToDateString, formatOperationalDateLabel } from '../lib/operationalDate';
import { usePreferences } from '../lib/preferences';
import { SearchInput } from '../components/common/SearchInput';
import { EmptyState } from '../components/common/EmptyState';
import { StatCard } from '../components/common/StatCard';
import { PageHeader } from '../components/common/PageHeader';
import { BarList, ChartLegend, ColumnChart } from '../components/charts/Charts';

interface AuditLogsProps {
  logs: AuditLog[];
  users: PortalUser[];
  branches: Branch[];
  hasGlobalAccess: boolean;
  selectedBranchId?: string | null;
  onSelectLog: (log: AuditLog) => void;
}

type Outcome = 'all' | 'success' | 'denied' | 'failure';
type Period = 'all' | 'today' | '7d' | '30d';

const PAGE_SIZE = 50;

function karachiDay(iso: string): string {
  return getKarachiDateString(new Date(iso));
}

function formatTime(iso: string): string {
  return new Date(iso).toLocaleTimeString('en-US', { timeZone: 'Asia/Karachi', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function formatDayHeading(day: string): string {
  const today = getKarachiDateString();
  if (day === today) return `Today · ${formatOperationalDateLabel(day)}`;
  if (day === addDaysToDateString(today, -1)) return `Yesterday · ${formatOperationalDateLabel(day)}`;
  const [y, m, d] = day.split('-').map(Number);
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long' }).format(new Date(Date.UTC(y, m - 1, d)));
  return `${weekday} · ${formatOperationalDateLabel(day)}`;
}

function formatActionLabel(action: string): string {
  return action
    .replaceAll('.', ' ')
    .replaceAll('_', ' ')
    .replace(/^\w/, (c) => c.toUpperCase())
    .replace(/\b(qr|ip|id|mfa|api)\b/gi, (m) => m.toUpperCase());
}

function formatResourceLabel(resource: string): string {
  return resource.replaceAll('_', ' ').replace(/^\w/, (c) => c.toUpperCase());
}

function downloadBlob(content: string, type: string, filename: string) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.setAttribute('download', filename);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

const csvCell = (v: string) => `"${v.replaceAll('"', '""')}"`;

export function AuditLogs({ logs, users, branches, hasGlobalAccess, selectedBranchId, onSelectLog }: AuditLogsProps) {
  const { auditLogLimit } = usePreferences();
  const [searchQuery, setSearchQuery] = useState('');
  const [outcomeFilter, setOutcomeFilter] = useState<Outcome>('all');
  const [resourceFilter, setResourceFilter] = useState('all');
  const [branchFilter, setBranchFilter] = useState<string>(selectedBranchId || 'all');
  const [period, setPeriod] = useState<Period>('all');
  const [visible, setVisible] = useState(PAGE_SIZE);

  useEffect(() => {
    setBranchFilter(selectedBranchId || 'all');
  }, [selectedBranchId]);

  useEffect(() => {
    setVisible(PAGE_SIZE);
  }, [searchQuery, outcomeFilter, resourceFilter, branchFilter, period]);

  const userMap = useMemo(() => new Map(users.map((u) => [u.id, u])), [users]);
  const branchMap = useMemo(() => new Map(branches.map((b) => [b.id, b])), [branches]);

  function actorOf(log: AuditLog): { name: string; detail: string } {
    if (log.actor_user_id) {
      const u = userMap.get(log.actor_user_id);
      if (u) return { name: u.display_name || u.email, detail: u.email };
      return { name: 'Portal user', detail: `${log.actor_user_id.slice(0, 8)}…` };
    }
    if (log.actor_type === 'branch_device') return { name: 'Branch server', detail: 'Automated sync' };
    return { name: 'System', detail: 'Automated' };
  }

  const periodStart = useMemo(() => {
    const today = getKarachiDateString();
    if (period === 'today') return today;
    if (period === '7d') return addDaysToDateString(today, -6);
    if (period === '30d') return addDaysToDateString(today, -29);
    return null;
  }, [period]);

  const counts = useMemo(() => {
    let success = 0;
    let denied = 0;
    let failure = 0;
    const today = getKarachiDateString();
    let todayCount = 0;
    for (const l of logs) {
      if (l.outcome === 'success') success += 1;
      else if (l.outcome === 'denied') denied += 1;
      else failure += 1;
      if (karachiDay(l.created_at) === today) todayCount += 1;
    }
    const oldest = logs.length > 0 ? logs[logs.length - 1].created_at : null;
    return { total: logs.length, success, denied, failure, todayCount, oldest };
  }, [logs]);

  const filteredLogs = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return logs.filter((log) => {
      const actor = log.actor_user_id ? userMap.get(log.actor_user_id) : undefined;
      const matchesSearch =
        !q ||
        log.action.toLowerCase().includes(q) ||
        log.resource_type.toLowerCase().includes(q) ||
        (log.resource_id ?? '').toLowerCase().includes(q) ||
        (log.actor_user_id ?? '').toLowerCase().includes(q) ||
        (actor?.display_name ?? '').toLowerCase().includes(q) ||
        (actor?.email ?? '').toLowerCase().includes(q);
      const matchesOutcome = outcomeFilter === 'all' || log.outcome === outcomeFilter;
      const matchesResource = resourceFilter === 'all' || log.resource_type === resourceFilter;
      const matchesBranch =
        branchFilter === 'all' ? true : branchFilter === 'global' ? log.branch_id === null : log.branch_id === branchFilter;
      const matchesPeriod = !periodStart || karachiDay(log.created_at) >= periodStart;
      return matchesSearch && matchesOutcome && matchesResource && matchesBranch && matchesPeriod;
    });
  }, [logs, userMap, searchQuery, outcomeFilter, resourceFilter, branchFilter, periodStart]);

  const uniqueResources = useMemo(() => Array.from(new Set(logs.map((l) => l.resource_type))).sort(), [logs]);

  // Events per day (last 14 days) split by outcome, from the filtered set.
  const activity = useMemo(() => {
    const today = getKarachiDateString();
    const days = Array.from({ length: 14 }, (_, i) => addDaysToDateString(today, i - 13));
    const ok = new Map(days.map((d) => [d, 0]));
    const bad = new Map(days.map((d) => [d, 0]));
    for (const l of filteredLogs) {
      const d = karachiDay(l.created_at);
      if (!ok.has(d)) continue;
      if (l.outcome === 'success') ok.set(d, (ok.get(d) ?? 0) + 1);
      else bad.set(d, (bad.get(d) ?? 0) + 1);
    }
    return {
      labels: days.map((d) => formatOperationalDateLabel(d).replace(/, \d{4}$/, '')),
      ok: days.map((d) => ok.get(d) ?? 0),
      bad: days.map((d) => bad.get(d) ?? 0),
      any: days.some((d) => (ok.get(d) ?? 0) + (bad.get(d) ?? 0) > 0),
    };
  }, [filteredLogs]);

  const topActions = useMemo(() => {
    const tally = new Map<string, number>();
    for (const l of filteredLogs) tally.set(l.action, (tally.get(l.action) ?? 0) + 1);
    return Array.from(tally.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([action, count]) => ({ key: action, label: formatActionLabel(action), value: count }));
  }, [filteredLogs]);

  // Group visible rows under day headings.
  const grouped = useMemo(() => {
    const out: Array<{ day: string; rows: AuditLog[] }> = [];
    for (const log of filteredLogs.slice(0, visible)) {
      const day = karachiDay(log.created_at);
      const last = out[out.length - 1];
      if (last && last.day === day) last.rows.push(log);
      else out.push({ day, rows: [log] });
    }
    return out;
  }, [filteredLogs, visible]);

  function exportCsv() {
    const headers = ['Event ID', 'Timestamp (UTC)', 'Action', 'Outcome', 'Resource Type', 'Resource ID', 'Actor', 'Actor Email', 'Actor Type', 'Branch'];
    const rows = filteredLogs.map((l) => {
      const actor = actorOf(l);
      const br = l.branch_id ? branchMap.get(l.branch_id) : null;
      return [
        l.id,
        l.created_at,
        csvCell(l.action),
        l.outcome,
        l.resource_type,
        l.resource_id || '',
        csvCell(actor.name),
        csvCell(l.actor_user_id ? actor.detail : ''),
        l.actor_type,
        csvCell(br ? `${br.name} (${br.code})` : l.branch_id || 'Head Office'),
      ];
    });
    downloadBlob([headers.join(','), ...rows.map((r) => r.join(','))].join('\n'), 'text/csv;charset=utf-8;', `qms_system_logs_${Date.now()}.csv`);
  }

  function exportJson() {
    downloadBlob(JSON.stringify(filteredLogs, null, 2), 'application/json', `qms_system_logs_${Date.now()}.json`);
  }

  const attentionCount = counts.denied + counts.failure;
  const successRate = counts.total > 0 ? Math.round((counts.success / counts.total) * 1000) / 10 : 100;
  const filtersActive =
    Boolean(searchQuery) || outcomeFilter !== 'all' || resourceFilter !== 'all' || branchFilter !== 'all' || period !== 'all';

  function resetFilters() {
    setSearchQuery('');
    setOutcomeFilter('all');
    setResourceFilter('all');
    setBranchFilter('all');
    setPeriod('all');
  }

  return (
    <div className="module-container">
      <PageHeader
        icon={<ScrollText size={20} />}
        title="System Logs"
        subtitle={
          hasGlobalAccess
            ? 'Read-only record of administrative changes, branch setup and security events'
            : 'Read-only record of activity for your assigned branches'
        }
        actions={
          <>
            <button type="button" className="btn btn-secondary btn-sm" onClick={exportCsv} disabled={filteredLogs.length === 0}>
              <FileSpreadsheet size={14} /> Export CSV
            </button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={exportJson} disabled={filteredLogs.length === 0}>
              <Download size={14} /> Export JSON
            </button>
          </>
        }
      />

      <div className="metric-grid">
        <StatCard
          label="Events loaded"
          value={counts.total.toLocaleString('en-US')}
          detail={
            counts.oldest ? `Since ${formatOperationalDateLabel(karachiDay(counts.oldest))} · latest ${auditLogLimit}` : 'No events recorded yet'
          }
          icon={<ScrollText size={16} />}
        />
        <StatCard
          label="Events today"
          value={counts.todayCount.toLocaleString('en-US')}
          detail="Recorded since midnight (PKT)"
          icon={<CalendarDays size={16} />}
        />
        <StatCard
          label="Success rate"
          value={`${successRate}%`}
          detail={`${counts.success.toLocaleString('en-US')} completed actions`}
          icon={<CheckCircle2 size={16} />}
        />
        <StatCard
          label="Denied or failed"
          value={attentionCount.toLocaleString('en-US')}
          detail={`${counts.denied} denied · ${counts.failure} failed`}
          icon={<AlertTriangle size={16} />}
          tone={attentionCount > 0 ? 'red' : 'slate'}
          accent={attentionCount > 0 ? 'amber' : 'none'}
        />
      </div>

      <div className="viz-grid-2">
        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>Activity, Last 14 Days</h2>
              <p>Events per day for the current filters (PKT)</p>
            </div>
            <ChartLegend
              items={[
                { name: 'Successful', color: 'var(--series-1)' },
                { name: 'Denied / failed', color: 'var(--status-critical)' },
              ]}
            />
          </div>
          <div className="panel-body">
            {activity.any ? (
              <ColumnChart
                categories={activity.labels}
                height={210}
                series={[
                  { key: 'ok', name: 'Successful', color: 'var(--series-1)', values: activity.ok },
                  { key: 'bad', name: 'Denied / failed', color: 'var(--status-critical)', values: activity.bad },
                ]}
                ariaLabel="System log events per day"
              />
            ) : (
              <p className="viz-empty">No events in the last 14 days for the current filters.</p>
            )}
          </div>
        </section>

        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>Most Frequent Events</h2>
              <p>Select an event to filter the log</p>
            </div>
          </div>
          <div className="panel-body">
            <BarList
              rows={topActions}
              emptyText="No events match the current filters."
              onSelect={(action) => setSearchQuery(action)}
            />
          </div>
        </section>
      </div>

      <div className="toolbar-card">
        <div className="toolbar-left">
          <SearchInput
            value={searchQuery}
            onChange={setSearchQuery}
            placeholder="Search event, resource or user…"
            className="filter-search"
          />
          <div className="filter-select-wrap">
            <Filter size={14} className="filter-icon" />
            <select value={period} onChange={(e) => setPeriod(e.target.value as Period)} className="toolbar-select" aria-label="Period">
              <option value="all">All loaded</option>
              <option value="today">Today</option>
              <option value="7d">Last 7 days</option>
              <option value="30d">Last 30 days</option>
            </select>
          </div>
          <div className="filter-select-wrap">
            <select
              value={outcomeFilter}
              onChange={(e) => setOutcomeFilter(e.target.value as Outcome)}
              className="toolbar-select"
              aria-label="Outcome"
            >
              <option value="all">All outcomes</option>
              <option value="success">Successful</option>
              <option value="denied">Denied</option>
              <option value="failure">Failed</option>
            </select>
          </div>
          <div className="filter-select-wrap">
            <select value={resourceFilter} onChange={(e) => setResourceFilter(e.target.value)} className="toolbar-select" aria-label="Resource">
              <option value="all">All resources</option>
              {uniqueResources.map((res) => (
                <option key={res} value={res}>
                  {formatResourceLabel(res)}
                </option>
              ))}
            </select>
          </div>
          <div className="filter-select-wrap">
            <select value={branchFilter} onChange={(e) => setBranchFilter(e.target.value)} className="toolbar-select" aria-label="Scope">
              <option value="all">All scopes</option>
              <option value="global">Head Office only</option>
              {branches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name} ({b.code})
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="toolbar-right">
          {filtersActive && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={resetFilters}>
              Clear filters
            </button>
          )}
          <span className="record-count">
            {filteredLogs.length.toLocaleString('en-US')} of {logs.length.toLocaleString('en-US')} events
          </span>
        </div>
      </div>

      <section className="panel directory-panel">
        {filteredLogs.length === 0 ? (
          <EmptyState
            icon={<ShieldCheck size={28} />}
            title={logs.length === 0 ? 'No system logs recorded yet' : 'No events match the filters'}
            text={
              logs.length === 0
                ? 'Administrative, security and branch events will appear here as they are recorded.'
                : 'Change or clear the filters to see more events.'
            }
            action={
              logs.length > 0 && filtersActive ? (
                <button type="button" className="btn btn-secondary btn-sm" onClick={resetFilters}>
                  Clear filters
                </button>
              ) : undefined
            }
          />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th style={{ width: 110 }}>Time (PKT)</th>
                  <th>Event</th>
                  <th>Outcome</th>
                  <th>Scope</th>
                  <th>Performed by</th>
                  <th className="col-right">Details</th>
                </tr>
              </thead>
              <tbody>
                {grouped.map((group) => (
                  <Fragment key={group.day}>
                    <tr className="log-day-row">
                      <td colSpan={6}>
                        {formatDayHeading(group.day)} · {group.rows.length} event{group.rows.length === 1 ? '' : 's'}
                      </td>
                    </tr>
                    {group.rows.map((log) => {
                      const br = log.branch_id ? branchMap.get(log.branch_id) : null;
                      const actor = actorOf(log);
                      return (
                        <tr key={log.id} className="clickable-row" onClick={() => onSelectLog(log)}>
                          <td>
                            <span className="log-time">
                              <strong>{formatTime(log.created_at)}</strong>
                            </span>
                          </td>
                          <td>
                            <strong title={log.action}>{formatActionLabel(log.action)}</strong>
                            <span className="sub-id">{formatResourceLabel(log.resource_type)}</span>
                          </td>
                          <td>
                            <span className={`log-outcome ${log.outcome}`}>
                              {log.outcome === 'success' ? 'Successful' : log.outcome === 'denied' ? 'Denied' : 'Failed'}
                            </span>
                          </td>
                          <td>
                            {br ? (
                              <span title={br.code}>{br.name}</span>
                            ) : log.branch_id ? (
                              <span className="code-pill">{log.branch_id.slice(0, 8)}…</span>
                            ) : (
                              <span className="text-muted">Head Office</span>
                            )}
                          </td>
                          <td>
                            <span className="log-actor">
                              <strong>{actor.name}</strong>
                              <span>{actor.detail}</span>
                            </span>
                          </td>
                          <td className="col-right">
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              onClick={(e) => {
                                e.stopPropagation();
                                onSelectLog(log);
                              }}
                            >
                              <Eye size={12} /> View
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {filteredLogs.length > visible && (
          <div className="panel-footnote" style={{ justifyContent: 'center' }}>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setVisible((v) => v + PAGE_SIZE)}>
              Show {Math.min(PAGE_SIZE, filteredLogs.length - visible)} more
            </button>
          </div>
        )}

        <div className="panel-footnote">
          <LockKeyhole size={14} />
          <span>
            Logs are append-only and cannot be edited. Showing the latest {auditLogLimit} entries; change this under Settings → System log history.
          </span>
        </div>
      </section>
    </div>
  );
}
