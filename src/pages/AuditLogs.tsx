import { useState, useMemo } from 'react';
import {
  ShieldCheck,
  Filter,
  Activity,
  FileSpreadsheet,
  Download,
  Eye,
  LockKeyhole,
} from 'lucide-react';
import type { AuditLog, Branch } from '../lib/types';
import { Badge } from '../components/common/Badge';
import { SearchInput } from '../components/common/SearchInput';
import { EmptyState } from '../components/common/EmptyState';

interface AuditLogsProps {
  logs: AuditLog[];
  branches: Branch[];
  hasGlobalAccess: boolean;
  onSelectLog: (log: AuditLog) => void;
}

export function AuditLogs({ logs, branches, hasGlobalAccess, onSelectLog }: AuditLogsProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [outcomeFilter, setOutcomeFilter] = useState<'all' | 'success' | 'denied' | 'failure'>('all');
  const [resourceFilter, setResourceFilter] = useState('all');
  const [branchFilter, setBranchFilter] = useState('all');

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
    link.setAttribute('download', `qms_audit_logs_${Date.now()}.csv`);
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
    link.setAttribute('download', `qms_audit_logs_${Date.now()}.json`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  }

  return (
    <div className="module-container">
      {/* Filtering Toolbar */}
      <div className="toolbar-card">
        <div className="toolbar-left">
          <SearchInput
            value={searchQuery}
            onChange={setSearchQuery}
            placeholder="Search action, resource, actor UUID…"
            className="filter-search"
          />

          <div className="filter-select-wrap">
            <Filter size={14} className="filter-icon" />
            <select
              value={outcomeFilter}
              onChange={(e) => setOutcomeFilter(e.target.value as any)}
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
          <button className="btn btn-secondary btn-sm" onClick={exportCsv} title="Export CSV">
            <FileSpreadsheet size={14} /> Export CSV
          </button>
          <button className="btn btn-secondary btn-sm" onClick={exportJson} title="Export JSON">
            <Download size={14} /> Export JSON
          </button>
        </div>
      </div>

      {/* Main Audit Table */}
      <section className="panel directory-panel">
        <div className="panel-heading">
          <div>
            <h2>Immutable Head Office Audit Trail</h2>
            <p>
              {hasGlobalAccess
                ? 'Organization-wide administrative, authentication, and security events'
                : 'Audit records permitted by branch-manager scope'}
            </p>
          </div>
          <span className="record-count">
            SHOWING {filteredLogs.length} OF {logs.length}
          </span>
        </div>

        {filteredLogs.length === 0 ? (
          <EmptyState
            icon={<ShieldCheck size={28} />}
            title="No audit logs match criteria"
            text={
              logs.length === 0
                ? 'No audit events recorded yet.'
                : `No events match the active filters or search query "${searchQuery}".`
            }
          />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>ACTION / EVENT</th>
                  <th>OUTCOME</th>
                  <th>RESOURCE</th>
                  <th>SCOPE</th>
                  <th>ACTOR</th>
                  <th>TIMESTAMP</th>
                  <th>DETAILS</th>
                </tr>
              </thead>
              <tbody>
                {filteredLogs.map((log) => {
                  const br = log.branch_id ? branches.find((b) => b.id === log.branch_id) : null;
                  return (
                    <tr key={log.id} onClick={() => onSelectLog(log)}>
                      <td>
                        <div className="event-cell">
                          <span className={`activity-indicator ${log.outcome}`}>
                            <Activity size={13} />
                          </span>
                          <div>
                            <strong>{log.action.replaceAll('.', ' ')}</strong>
                            <span className="sub-id">{log.action}</span>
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
                        >
                          {log.outcome}
                        </Badge>
                      </td>

                      <td>
                        <div className="resource-cell">
                          <span className="resource-tag">{log.resource_type}</span>
                          {log.resource_id && (
                            <span className="sub-id mono">{log.resource_id.slice(0, 10)}…</span>
                          )}
                        </div>
                      </td>

                      <td>
                        {br ? (
                          <span className="code-pill" title={br.name}>
                            {br.code}
                          </span>
                        ) : log.branch_id ? (
                          <span className="code-pill mono">{log.branch_id.slice(0, 8)}…</span>
                        ) : (
                          <span className="global-scope-pill">Global HO</span>
                        )}
                      </td>

                      <td>
                        <span className="actor-cell mono">
                          {log.actor_user_id ? `${log.actor_user_id.slice(0, 8)}…` : 'system'}
                        </span>
                      </td>

                      <td>
                        <time className="audit-time">
                          {new Date(log.created_at).toLocaleString([], {
                            dateStyle: 'short',
                            timeStyle: 'short',
                          })}
                        </time>
                      </td>

                      <td>
                        <button
                          className="button button-secondary small-btn"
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
          Append-only guarantee: PostgreSQL triggers block UPDATE and DELETE operations on <code>public.audit_logs</code>.
        </div>
      </section>
    </div>
  );
}
