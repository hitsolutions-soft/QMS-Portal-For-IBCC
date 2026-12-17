import { useState, useMemo, useEffect } from 'react';
import {
  ScrollText,
  ShieldCheck,
  Filter,
  Activity,
  FileSpreadsheet,
  Download,
  Eye,
  LockKeyhole,
  CheckCircle2,
  AlertTriangle,
} from 'lucide-react';
import type { AuditLog, Branch } from '../lib/types';
import { Badge } from '../components/common/Badge';
import { SearchInput } from '../components/common/SearchInput';
import { EmptyState } from '../components/common/EmptyState';
import { StatCard } from '../components/common/StatCard';
import { PageHeader } from '../components/common/PageHeader';

interface AuditLogsProps {
  logs: AuditLog[];
  branches: Branch[];
  hasGlobalAccess: boolean;
  selectedBranchId?: string | null;
  onSelectLog: (log: AuditLog) => void;
}

export function AuditLogs({
  logs,
  branches,
  hasGlobalAccess,
  selectedBranchId,
  onSelectLog,
}: AuditLogsProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [outcomeFilter, setOutcomeFilter] = useState<'all' | 'success' | 'denied' | 'failure'>('all');
  const [resourceFilter, setResourceFilter] = useState('all');
  const [branchFilter, setBranchFilter] = useState<string>(selectedBranchId || 'all');

  useEffect(() => {
    setBranchFilter(selectedBranchId || 'all');
  }, [selectedBranchId]);

  const outcomeCounts = useMemo(() => {
    let success = 0;
    let denied = 0;
    let failure = 0;
    for (const l of logs) {
      if (l.outcome === 'success') success += 1;
      else if (l.outcome === 'denied') denied += 1;
      else failure += 1;
    }
    return { total: logs.length, success, denied, failure };
  }, [logs]);

  const filteredLogs = useMemo(() => {
    return logs.filter((log) => {
      const matchesSearch =
        log.action.toLowerCase().includes(searchQuery.toLowerCase()) ||
        (log.actor_user_id && log.actor_user_id.toLowerCase().includes(searchQuery.toLowerCase())) ||
        (log.resource_id && log.resource_id.toLowerCase().includes(searchQuery.toLowerCase())) ||
        log.resource_type.toLowerCase().includes(searchQuery.toLowerCase());

      const matchesOutcome = outcomeFilter === 'all' || log.outcome === outcomeFilter;
      const matchesResource = resourceFilter === 'all' || log.resource_type === resourceFilter;
      const matchesBranch =
        branchFilter === 'all'
          ? true
          : branchFilter === 'global'
          ? log.branch_id === null
          : log.branch_id === branchFilter;

      return matchesSearch && matchesOutcome && matchesResource && matchesBranch;
    });
  }, [logs, searchQuery, outcomeFilter, resourceFilter, branchFilter]);

  const uniqueResources = useMemo(() => {
    const set = new Set(logs.map((l) => l.resource_type));
    return Array.from(set);
  }, [logs]);

  function exportCsv() {
    const headers = ['Event ID', 'Action', 'Resource Type', 'Resource ID', 'Actor ID', 'Actor Type', 'Branch ID', 'Outcome', 'Timestamp'];
    const rows = filteredLogs.map((l) => [
      l.id,
      `"${l.action}"`,
      l.resource_type,
      l.resource_id || '',
      l.actor_user_id || 'system',
      l.actor_type,
      l.branch_id || 'global',
      l.outcome,
      l.created_at,
    ]);
    const csvContent = [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');

    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute('download', `qms_system_logs_${Date.now()}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  }

  function exportJson() {
    const blob = new Blob([JSON.stringify(filteredLogs, null, 2)], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute('download', `qms_system_logs_${Date.now()}.json`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  }

  function formatActionLabel(action: string): string {
    return action
      .replaceAll('.', ' ')
      .replaceAll('_', ' ')
      .replace(/^\w/, (c) => c.toUpperCase())
      .replace(/\b(qr|ip|id)\b/gi, (m) => m.toUpperCase());
  }

  function formatResourceLabel(resource: string): string {
    return resource
      .replaceAll('_', ' ')
      .replace(/^\w/, (c) => c.toUpperCase());
  }

  const attentionCount = outcomeCounts.denied + outcomeCounts.failure;

  return (
    <div className="module-container">
      <PageHeader
        icon={<ScrollText size={20} />}
        title="System Logs"
        subtitle={
          hasGlobalAccess
            ? 'Administrative changes, branch setup events, and portal activity history'
            : 'System activity records for your assigned branch scope'
        }
        actions={
          <>
            <button type="button" className="btn btn-secondary btn-sm" onClick={exportCsv}>
              <FileSpreadsheet size={14} /> Export CSV
            </button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={exportJson}>
              <Download size={14} /> Export JSON
            </button>
          </>
        }
      />

      {/* System Logs Summary KPIs (3-card layout) */}
      <div className="metric-grid-3">
        <StatCard
          label="Total Events"
          value={String(outcomeCounts.total)}
          detail="Recorded administrative activity"
          icon={<ScrollText size={18} />}
          tone="blue"
          accent="blue"
        />
        <StatCard
          label="Successful Actions"
          value={String(outcomeCounts.success)}
          detail="Completed administrative operations"
          icon={<CheckCircle2 size={18} />}
          tone="green"
        />
        <StatCard
          label="Denied / Failed"
          value={String(attentionCount)}
          detail={`${outcomeCounts.denied} denied · ${outcomeCounts.failure} failed`}
          icon={<AlertTriangle size={18} />}
          tone={attentionCount > 0 ? 'amber' : 'slate'}
          accent={attentionCount > 0 ? 'amber' : 'none'}
        />
      </div>

      {/* Filter Strip */}
      <div className="toolbar-card">
        <div className="toolbar-left">
          <SearchInput
            value={searchQuery}
            onChange={setSearchQuery}
            placeholder="Search events, resource, or actor…"
            className="filter-search"
          />

          <div className="filter-select-wrap">
            <Filter size={14} className="filter-icon" />
            <select
              value={outcomeFilter}
              onChange={(e) => setOutcomeFilter(e.target.value as 'all' | 'success' | 'denied' | 'failure')}
              className="toolbar-select"
            >
              <option value="all">All Outcomes</option>
              <option value="success">Success</option>
              <option value="denied">Denied</option>
              <option value="failure">Failure</option>
            </select>
          </div>

          <div className="filter-select-wrap">
            <select
              value={resourceFilter}
              onChange={(e) => setResourceFilter(e.target.value)}
              className="toolbar-select"
            >
              <option value="all">All Resources</option>
              {uniqueResources.map((res) => (
                <option key={res} value={res}>
                  {res}
                </option>
              ))}
            </select>
          </div>

          <div className="filter-select-wrap">
            <select
              value={branchFilter}
              onChange={(e) => setBranchFilter(e.target.value)}
              className="toolbar-select"
            >
              <option value="all">All Scopes</option>
              <option value="global">Head Office (Global Only)</option>
              {branches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name} ({b.code})
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="toolbar-right">
          <span className="record-count">
            SHOWING {filteredLogs.length} OF {logs.length}
          </span>
        </div>
      </div>

      {/* Main Audit Table */}
      <section className="panel directory-panel">
        <div className="panel-heading">
          <div>
            <h2>Activity Log</h2>
            <p>Select any entry to inspect full event details and metadata</p>
          </div>
        </div>

        {filteredLogs.length === 0 ? (
          <EmptyState
            icon={<ShieldCheck size={28} />}
            title={logs.length === 0 ? 'No system logs recorded yet' : 'No system logs match criteria'}
            text={
              logs.length === 0
                ? 'Immutable administrative, security, and branch audit events will appear here automatically.'
                : searchQuery
                ? `No events match "${searchQuery}" under the active filters.`
                : 'No events match the selected outcome, resource, or branch scope filters.'
            }
            action={
              logs.length > 0 &&
              (searchQuery || outcomeFilter !== 'all' || resourceFilter !== 'all' || branchFilter !== 'all') ? (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => {
                    setSearchQuery('');
                    setOutcomeFilter('all');
                    setResourceFilter('all');
                    setBranchFilter('all');
                  }}
                >
                  Reset Filters
                </button>
              ) : undefined
            }
          />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Event</th>
                  <th>Outcome</th>
                  <th>Resource</th>
                  <th>Branch</th>
                  <th>Actor</th>
                  <th>Timestamp (PKT)</th>
                  <th className="col-right">Details</th>
                </tr>
              </thead>
              <tbody>
                {filteredLogs.map((log) => {
                  const br = log.branch_id ? branches.find((b) => b.id === log.branch_id) : null;
                  return (
                    <tr key={log.id} className="clickable-row" onClick={() => onSelectLog(log)}>
                      <td>
                        <div className="event-cell">
                          <span className={`activity-indicator ${log.outcome}`}>
                            <Activity size={13} />
                          </span>
                          <div>
                            <strong title={log.action}>{formatActionLabel(log.action)}</strong>
                          </div>
                        </div>
                      </td>

                      <td>
                        <Badge
                          variant={
                            log.outcome === 'success'
                              ? 'green'
                              : log.outcome === 'denied'
                              ? 'amber'
                              : 'red'
                          }
                          dot
                        >
                          {log.outcome}
                        </Badge>
                      </td>

                      <td>
                        <div className="resource-cell">
                          <span className="resource-tag">{formatResourceLabel(log.resource_type)}</span>
                        </div>
                      </td>

                      <td>
                        {br ? (
                          <span className="code-pill" title={`${br.name} (${br.code})`}>
                            {br.code}
                          </span>
                        ) : log.branch_id ? (
                          <span className="code-pill mono">{log.branch_id.slice(0, 8)}…</span>
                        ) : (
                          <span className="global-scope-pill">Head Office</span>
                        )}
                      </td>

                      <td>
                        <span className="actor-cell mono">
                          {log.actor_user_id ? `${log.actor_user_id.slice(0, 8)}…` : 'System'}
                        </span>
                      </td>

                      <td>
                        <time className="audit-time">
                          {new Date(log.created_at).toLocaleString('en-US', {
                            timeZone: 'Asia/Karachi',
                            month: 'short',
                            day: 'numeric',
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                        </time>
                      </td>

                      <td className="col-right">
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={(e) => {
                            e.stopPropagation();
                            onSelectLog(log);
                          }}
                        >
                          <Eye size={12} /> Inspect
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        <div className="panel-footnote">
          <LockKeyhole size={14} />
          <span>System logs are read-only and retained for administrative audit review.</span>
        </div>
      </section>
    </div>
  );
}
