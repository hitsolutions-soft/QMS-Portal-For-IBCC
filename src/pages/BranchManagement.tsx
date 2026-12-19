import { useState, useMemo, useEffect, useCallback } from 'react';
import {
  Building2,
  Plus,
  Filter,
  Edit2,
  Globe,
  ArrowRight,
  QrCode,
  ExternalLink,
  CheckCircle2,
  Wifi,
  LayoutGrid,
  List,
  RefreshCw,
} from 'lucide-react';
import type {
  Branch,
  BranchComparisonRecord,
  BranchMonitoringCard,
  BranchStatus,
  PageId,
  PortalAccess,
  PortalRole,
} from '../lib/types';
import { canManageBranches } from '../lib/permissions';
import { loadAnalyticsBranchComparison, loadBranchMonitoringCards } from '../lib/data';
import { getKarachiDateString, OPERATIONAL_TIMEZONE } from '../lib/operationalDate';
import { Badge } from '../components/common/Badge';
import { SearchInput } from '../components/common/SearchInput';
import { EmptyState } from '../components/common/EmptyState';
import { StatCard } from '../components/common/StatCard';
import { PageHeader } from '../components/common/PageHeader';
import { ChartLegend, StackedBar } from '../components/charts/Charts';
import { BranchDetailPage } from './BranchDetailPage';

interface BranchManagementProps {
  access: PortalAccess;
  roles: PortalRole[];
  hasGlobalAccess: boolean;
  onOpenAddBranch: () => void;
  onEditBranch: (branch: Branch) => void;
  onOpenBranchInNewTab: (branchId: string, page?: PageId) => void;
  onSelectBranchScope?: (branchId: string | null) => void;
  initialSelectedBranchId?: string | null;
}

type ViewMode = 'cards' | 'table';
type ConnectivityFilter = 'all' | 'online' | 'offline';

const VIEW_STORAGE_KEY = 'qms_branches_view';
const POLL_MS = 30_000;

function statusVariant(status: BranchStatus) {
  return status === 'active' ? 'blue' : status === 'maintenance' ? 'amber' : 'red';
}

function formatContact(iso: string | null | undefined): string {
  if (!iso) return 'Never';
  return new Date(iso).toLocaleString('en-US', {
    timeZone: OPERATIONAL_TIMEZONE,
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function BranchManagement({
  access,
  roles,
  hasGlobalAccess,
  onOpenAddBranch,
  onEditBranch,
  onOpenBranchInNewTab,
  onSelectBranchScope,
  initialSelectedBranchId,
}: BranchManagementProps) {
  const canManage = canManageBranches(roles);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | BranchStatus>('all');
  const [connectivityFilter, setConnectivityFilter] = useState<ConnectivityFilter>('all');
  const [viewMode, setViewMode] = useState<ViewMode>(() => {
    try {
      return window.localStorage.getItem(VIEW_STORAGE_KEY) === 'table' ? 'table' : 'cards';
    } catch {
      return 'cards';
    }
  });
  const [cards, setCards] = useState<BranchMonitoringCard[]>([]);
  const [today, setToday] = useState<BranchComparisonRecord[]>([]);
  const [liveLoading, setLiveLoading] = useState(false);
  const [selectedBranch, setSelectedBranch] = useState<Branch | null>(() => {
    if (initialSelectedBranchId) {
      return access.branches.find((b) => b.id === initialSelectedBranchId) || null;
    }
    return null;
  });

  useEffect(() => {
    if (initialSelectedBranchId) {
      const found = access.branches.find((b) => b.id === initialSelectedBranchId);
      if (found) setSelectedBranch(found);
    } else if (selectedBranch) {
      const refreshed = access.branches.find((b) => b.id === selectedBranch.id) || null;
      setSelectedBranch(refreshed);
    }
  }, [initialSelectedBranchId, access.branches]);

  useEffect(() => {
    try {
      window.localStorage.setItem(VIEW_STORAGE_KEY, viewMode);
    } catch {
      // Ignore storage restrictions
    }
  }, [viewMode]);

  const loadLive = useCallback(async () => {
    setLiveLoading(true);
    try {
      const day = getKarachiDateString();
      const [nextCards, nextToday] = await Promise.all([
        loadBranchMonitoringCards(),
        loadAnalyticsBranchComparison(day, day),
      ]);
      setCards(nextCards);
      setToday(nextToday);
    } catch (err) {
      console.warn('Branch live status unavailable:', err);
    } finally {
      setLiveLoading(false);
    }
  }, []);

  useEffect(() => {
    if (selectedBranch) return;
    void loadLive();
    const timer = setInterval(() => void loadLive(), POLL_MS);
    return () => clearInterval(timer);
  }, [loadLive, selectedBranch]);

  const rows = useMemo(() => {
    const cardMap = new Map(cards.map((c) => [c.branch_id, c]));
    const todayMap = new Map(today.map((t) => [t.branch_id, t]));
    return access.branches.map((branch) => {
      const live = cardMap.get(branch.id) ?? null;
      const day = todayMap.get(branch.id) ?? null;
      return {
        branch,
        online: Boolean(live?.is_connected),
        lastContact: live?.last_heartbeat_at || live?.last_ingested_at || null,
        countersOnline: live?.active_counters ?? 0,
        countersTotal: live?.total_counters ?? 0,
        waiting: live?.waiting_tickets ?? 0,
        printed: day?.total_issued ?? 0,
        served: day?.total_completed ?? live?.completed_today ?? 0,
        installed: Boolean(live?.installation_id),
      };
    });
  }, [access.branches, cards, today]);

  const filteredRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return rows.filter(({ branch, online }) => {
      const matchesSearch =
        !q ||
        branch.name.toLowerCase().includes(q) ||
        branch.code.toLowerCase().includes(q) ||
        branch.timezone.toLowerCase().includes(q);
      const matchesStatus = statusFilter === 'all' || branch.status === statusFilter;
      const matchesConn =
        connectivityFilter === 'all' || (connectivityFilter === 'online' ? online : !online);
      return matchesSearch && matchesStatus && matchesConn;
    });
  }, [rows, searchQuery, statusFilter, connectivityFilter]);

  const statusCounts = useMemo(() => {
    const total = access.branches.length;
    const active = access.branches.filter((b) => b.status === 'active').length;
    const maintenance = access.branches.filter((b) => b.status === 'maintenance').length;
    const inactive = access.branches.filter((b) => b.status === 'inactive').length;
    const qrEnabled = access.branches.filter((b) => b.qr_tracking_enabled !== false).length;
    const online = rows.filter((r) => r.online).length;
    const countersOnline = rows.reduce((s, r) => s + r.countersOnline, 0);
    const countersTotal = rows.reduce((s, r) => s + r.countersTotal, 0);
    const printedToday = rows.reduce((s, r) => s + r.printed, 0);
    return { total, active, maintenance, inactive, qrEnabled, online, countersOnline, countersTotal, printedToday };
  }, [access.branches, rows]);

  const filtersActive = Boolean(searchQuery) || statusFilter !== 'all' || connectivityFilter !== 'all';

  function resetFilters() {
    setSearchQuery('');
    setStatusFilter('all');
    setConnectivityFilter('all');
  }

  function openBranch(branch: Branch) {
    setSelectedBranch(branch);
    onSelectBranchScope?.(branch.id);
  }

  if (selectedBranch) {
    return (
      <BranchDetailPage
        branch={selectedBranch}
        roles={roles}
        hasGlobalAccess={hasGlobalAccess}
        onBack={() => setSelectedBranch(null)}
        onEditBranch={onEditBranch}
        onOpenBranchInNewTab={onOpenBranchInNewTab}
      />
    );
  }


  const branchActions = (branch: Branch) => (
    <>
      <button
        type="button"
        className="btn btn-primary btn-sm"
        onClick={(e) => {
          e.stopPropagation();
          openBranch(branch);
        }}
      >
        Open <ArrowRight size={12} />
      </button>
      <button
        type="button"
        className="btn btn-secondary btn-sm"
        onClick={(e) => {
          e.stopPropagation();
          onOpenBranchInNewTab(branch.id, 'branches');
        }}
        title={`Open ${branch.name} in a new browser tab`}
      >
        <ExternalLink size={12} /> New tab
      </button>
      {canManage && (
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={(e) => {
            e.stopPropagation();
            onEditBranch(branch);
          }}
        >
          <Edit2 size={12} /> Edit
        </button>
      )}
    </>
  );

  return (
    <div className="module-container">
      <PageHeader
        icon={<Building2 size={20} />}
        title="Branches"
        subtitle={
          hasGlobalAccess
            ? 'Registered IBCC branches with live connectivity, counters and today’s activity'
            : 'Assigned IBCC branches available to your account'
        }
        actions={
          <>
            <button
              type="button"
              className="icon-button"
              title="Refresh live status"
              aria-label="Refresh live status"
              onClick={() => void loadLive()}
              disabled={liveLoading}
            >
              <RefreshCw size={15} className={liveLoading ? 'spin' : ''} />
            </button>
            {canManage && (
              <button type="button" className="btn btn-primary btn-sm" onClick={onOpenAddBranch}>
                <Plus size={14} /> Register Branch
              </button>
            )}
          </>
        }
      />

      <div className="metric-grid">
        <StatCard
          label="Registered branches"
          value={String(statusCounts.total)}
          detail={`${statusCounts.active} active · ${statusCounts.maintenance} maintenance · ${statusCounts.inactive} inactive`}
          icon={<Building2 size={16} />}
        />
        <StatCard
          label="Online now"
          value={`${statusCounts.online} / ${statusCounts.total}`}
          detail="Branch servers with a heartbeat in the last 45 s"
          icon={<Wifi size={16} />}
          accent={statusCounts.total > 0 && statusCounts.online < statusCounts.active ? 'amber' : 'none'}
        />
        <StatCard
          label="Counters online"
          value={`${statusCounts.countersOnline} / ${statusCounts.countersTotal}`}
          detail={`${statusCounts.printedToday} tickets printed today across all branches`}
          icon={<CheckCircle2 size={16} />}
        />
        <StatCard
          label="Public QR tracking"
          value={`${statusCounts.qrEnabled} / ${statusCounts.total}`}
          detail="Branches offering citizen queue tracking"
          icon={<QrCode size={16} />}
        />
      </div>

      <section className="panel">
        <div className="panel-body viz-grid-2 even" style={{ gap: 28 }}>
          <div>
            <div className="panel-subhead">Registry status</div>
            <StackedBar
              height={12}
              segments={[
                { key: 'active', label: 'Active', value: statusCounts.active, color: 'var(--series-1)' },
                { key: 'maintenance', label: 'Maintenance', value: statusCounts.maintenance, color: 'var(--series-4)' },
                { key: 'inactive', label: 'Inactive', value: statusCounts.inactive, color: 'var(--viz-neutral)' },
              ]}
            />
            <div style={{ marginTop: 10 }}>
              <ChartLegend
                items={[
                  { name: `Active ${statusCounts.active}`, color: 'var(--series-1)' },
                  { name: `Maintenance ${statusCounts.maintenance}`, color: 'var(--series-4)' },
                  { name: `Inactive ${statusCounts.inactive}`, color: 'var(--viz-neutral)' },
                ]}
              />
            </div>
          </div>
          <div>
            <div className="panel-subhead">Server connectivity</div>
            <StackedBar
              height={12}
              segments={[
                { key: 'online', label: 'Online', value: statusCounts.online, color: 'var(--status-good)' },
                { key: 'offline', label: 'Offline', value: statusCounts.total - statusCounts.online, color: 'var(--viz-neutral)' },
              ]}
            />
            <div style={{ marginTop: 10 }}>
              <ChartLegend
                items={[
                  { name: `Online ${statusCounts.online}`, color: 'var(--status-good)' },
                  { name: `Offline ${statusCounts.total - statusCounts.online}`, color: 'var(--viz-neutral)' },
                ]}
              />
            </div>
          </div>
        </div>
      </section>

      <div className="toolbar-card">
        <div className="toolbar-left">
          <SearchInput
            value={searchQuery}
            onChange={setSearchQuery}
            placeholder="Search by branch name, code or timezone…"
            className="filter-search"
          />
          <div className="filter-select-wrap">
            <Filter size={14} className="filter-icon" />
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as 'all' | BranchStatus)}
              className="toolbar-select"
              aria-label="Filter by registry status"
            >
              <option value="all">All statuses ({statusCounts.total})</option>
              <option value="active">Active ({statusCounts.active})</option>
              <option value="maintenance">Maintenance ({statusCounts.maintenance})</option>
              <option value="inactive">Inactive ({statusCounts.inactive})</option>
            </select>
          </div>
          <div className="filter-select-wrap">
            <select
              value={connectivityFilter}
              onChange={(e) => setConnectivityFilter(e.target.value as ConnectivityFilter)}
              className="toolbar-select"
              aria-label="Filter by connectivity"
            >
              <option value="all">Any connectivity</option>
              <option value="online">Online</option>
              <option value="offline">Offline</option>
            </select>
          </div>
        </div>
        <div className="toolbar-right">
          <span className="record-count">
            {filteredRows.length} of {access.branches.length} branches
          </span>
          <div className="segmented" role="group" aria-label="Layout">
            <button type="button" className={viewMode === 'cards' ? 'active' : ''} onClick={() => setViewMode('cards')}>
              <LayoutGrid size={13} /> Cards
            </button>
            <button type="button" className={viewMode === 'table' ? 'active' : ''} onClick={() => setViewMode('table')}>
              <List size={13} /> Table
            </button>
          </div>
        </div>
      </div>

      {filteredRows.length === 0 ? (
        <section className="panel">
          <EmptyState
            icon={<Building2 size={28} />}
            title={access.branches.length === 0 ? 'No branches found' : 'No matching branches'}
            text={
              access.branches.length === 0
                ? 'No branch records are visible to your account. Contact an administrator to assign a branch or register one above.'
                : 'No branch matches the current search and filters.'
            }
            action={
              canManage && access.branches.length === 0 ? (
                <button type="button" className="btn btn-primary btn-sm" onClick={onOpenAddBranch}>
                  <Plus size={14} /> Register First Branch
                </button>
              ) : filtersActive ? (
                <button type="button" className="btn btn-secondary btn-sm" onClick={resetFilters}>
                  Reset filters
                </button>
              ) : undefined
            }
          />
        </section>
      ) : viewMode === 'cards' ? (
        <div className="branch-card-grid">
          {filteredRows.map((row) => (
            <div
              key={row.branch.id}
              className="branch-card"
              role="button"
              tabIndex={0}
              onClick={() => openBranch(row.branch)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') openBranch(row.branch);
              }}
            >
              <div className="branch-card-head">
                <div style={{ minWidth: 0 }}>
                  <strong>{row.branch.name}</strong>
                  <span className="sub-id">
                    <span className="mono">{row.branch.code}</span>
                  </span>
                </div>
                <Badge variant={statusVariant(row.branch.status)} size="sm">
                  {row.branch.status.toUpperCase()}
                </Badge>
              </div>

              <span className={`status-line ${row.online ? 'ok' : row.branch.status === 'active' ? 'bad' : ''}`}>
                {row.online ? 'Server online' : row.installed ? 'Server offline' : 'Server not installed'}
              </span>

              <div className="branch-card-stats">
                <div>
                  <strong>{row.printed}</strong>
                  <span>Printed today</span>
                </div>
                <div>
                  <strong>{row.served}</strong>
                  <span>Served today</span>
                </div>
                <div>
                  <strong>{row.waiting}</strong>
                  <span>Waiting now</span>
                </div>
              </div>

              <div className="branch-card-meta">
                <div>
                  <span>Counters online</span>
                  <b>
                    {row.countersOnline} / {row.countersTotal}
                  </b>
                </div>
                <div>
                  <span>Last contact (PKT)</span>
                  <b>{formatContact(row.lastContact)}</b>
                </div>
                <div>
                  <span>Public QR tracking</span>
                  <b>{row.branch.qr_tracking_enabled !== false ? 'Enabled' : 'Disabled'}</b>
                </div>
              </div>

              <div className="branch-card-actions">{branchActions(row.branch)}</div>
            </div>
          ))}
        </div>
      ) : (
        <section className="panel directory-panel">
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Branch</th>
                  <th>Registry</th>
                  <th>Connectivity</th>
                  <th>Counters</th>
                  <th>Printed today</th>
                  <th>Served today</th>
                  <th>Public QR</th>
                  <th>Timezone</th>
                  <th className="col-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredRows.map((row) => (
                  <tr key={row.branch.id} className="clickable-row" onClick={() => openBranch(row.branch)}>
                    <td>
                      <div className="table-branch">
                        <div className="branch-symbol">
                          <Building2 size={15} />
                        </div>
                        <div>
                          <strong>{row.branch.name}</strong>
                          <span className="sub-id">
                            <span className="mono">{row.branch.code}</span>
                          </span>
                        </div>
                      </div>
                    </td>
                    <td>
                      <Badge variant={statusVariant(row.branch.status)} size="sm">
                        {row.branch.status.toUpperCase()}
                      </Badge>
                    </td>
                    <td>
                      <span className={`status-line ${row.online ? 'ok' : row.branch.status === 'active' ? 'bad' : ''}`}>
                        {row.online ? 'Online' : 'Offline'}
                      </span>
                      <span className="sub-id">{formatContact(row.lastContact)}</span>
                    </td>
                    <td>
                      {row.countersOnline} / {row.countersTotal}
                    </td>
                    <td>
                      <strong>{row.printed}</strong>
                    </td>
                    <td>{row.served}</td>
                    <td>{row.branch.qr_tracking_enabled !== false ? 'Enabled' : 'Disabled'}</td>
                    <td>
                      <div className="timezone-cell">
                        <Globe size={13} />
                        <span>{row.branch.timezone}</span>
                      </div>
                    </td>
                    <td className="col-right">
                      <div className="table-actions">{branchActions(row.branch)}</div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
