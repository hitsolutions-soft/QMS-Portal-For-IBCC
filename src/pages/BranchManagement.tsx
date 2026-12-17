import { useState, useMemo, useEffect } from 'react';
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
  Wrench,
} from 'lucide-react';
import type { Branch, BranchStatus, PageId, PortalAccess, PortalRole } from '../lib/types';
import { canManageBranches } from '../lib/permissions';
import { Badge } from '../components/common/Badge';
import { SearchInput } from '../components/common/SearchInput';
import { EmptyState } from '../components/common/EmptyState';
import { StatCard } from '../components/common/StatCard';
import { PageHeader } from '../components/common/PageHeader';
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

  const filteredBranches = useMemo(() => {
    return access.branches.filter((branch) => {
      const matchesSearch =
        branch.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
        branch.code.toLowerCase().includes(searchQuery.toLowerCase()) ||
        branch.timezone.toLowerCase().includes(searchQuery.toLowerCase());

      const matchesStatus = statusFilter === 'all' || branch.status === statusFilter;

      return matchesSearch && matchesStatus;
    });
  }, [access.branches, searchQuery, statusFilter]);

  const statusCounts = useMemo(() => {
    const total = access.branches.length;
    const active = access.branches.filter((b) => b.status === 'active').length;
    const maintenance = access.branches.filter((b) => b.status === 'maintenance').length;
    const inactive = access.branches.filter((b) => b.status === 'inactive').length;
    const qrEnabled = access.branches.filter((b) => b.qr_tracking_enabled !== false).length;
    return { total, active, maintenance, inactive, qrEnabled };
  }, [access.branches]);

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

  return (
    <div className="module-container">
      <PageHeader
        icon={<Building2 size={20} />}
        title="Branches"
        subtitle={
          hasGlobalAccess
            ? 'Manage registered IBCC branches, registry status, and branch monitoring'
            : 'Assigned IBCC branches available to your account'
        }
        actions={
          canManage ? (
            <button type="button" className="btn btn-primary btn-sm" onClick={onOpenAddBranch}>
              <Plus size={14} /> Register Branch
            </button>
          ) : undefined
        }
      />

      {/* Branch Summary KPIs */}
      <div className="metric-grid">
        <StatCard
          label="Registered Branches"
          value={String(statusCounts.total)}
          detail="Total branches in directory"
          icon={<Building2 size={18} />}
          tone="blue"
          accent="blue"
        />
        <StatCard
          label="Active in Registry"
          value={String(statusCounts.active)}
          detail="Open for branch operations"
          icon={<CheckCircle2 size={18} />}
          tone="green"
        />
        <StatCard
          label="Maintenance / Inactive"
          value={String(statusCounts.maintenance + statusCounts.inactive)}
          detail={`${statusCounts.maintenance} maintenance · ${statusCounts.inactive} inactive`}
          icon={<Wrench size={18} />}
          tone={statusCounts.maintenance + statusCounts.inactive > 0 ? 'amber' : 'slate'}
          accent={statusCounts.maintenance + statusCounts.inactive > 0 ? 'amber' : 'none'}
        />
        <StatCard
          label="Public QR Enabled"
          value={String(statusCounts.qrEnabled)}
          detail={`of ${statusCounts.total} registered branches`}
          icon={<QrCode size={18} />}
          tone="slate"
        />
      </div>

      {/* Filter Strip */}
      <div className="toolbar-card">
        <div className="toolbar-left">
          <SearchInput
            value={searchQuery}
            onChange={setSearchQuery}
            placeholder="Search branches by code, name, timezone…"
            className="filter-search"
          />

          <div className="filter-select-wrap">
            <Filter size={14} className="filter-icon" />
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as 'all' | BranchStatus)}
              className="toolbar-select"
            >
              <option value="all">All Statuses ({statusCounts.total})</option>
              <option value="active">Active Only ({statusCounts.active})</option>
              <option value="maintenance">Maintenance ({statusCounts.maintenance})</option>
              <option value="inactive">Inactive ({statusCounts.inactive})</option>
            </select>
          </div>
        </div>

        <div className="toolbar-right">
          <span className="record-count">
            SHOWING {filteredBranches.length} OF {access.branches.length}
          </span>
        </div>
      </div>

      {/* Main Branch Directory Table */}
      <section className="panel directory-panel">
        <div className="panel-heading">
          <div>
            <h2>Branch Directory</h2>
            <p>Select a branch to view counters, queue activity, ticket history, and connection setup</p>
          </div>
        </div>

        {filteredBranches.length === 0 ? (
          <EmptyState
            icon={<Building2 size={28} />}
            title={access.branches.length === 0 ? 'No branches found' : 'No matching branches'}
            text={
              access.branches.length === 0
                ? 'No branch records are visible to your account. Contact an administrator to assign a branch or register one above.'
                : searchQuery
                ? `No branch matches "${searchQuery}". Clear your search or adjust the status filter.`
                : `No branches found with status "${statusFilter}". Reset filters to view all registered branches.`
            }
            action={
              canManage && access.branches.length === 0 ? (
                <button type="button" className="btn btn-primary btn-sm" onClick={onOpenAddBranch}>
                  <Plus size={14} /> Register First Branch
                </button>
              ) : searchQuery || statusFilter !== 'all' ? (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => {
                    setSearchQuery('');
                    setStatusFilter('all');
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
                  <th>Branch Name</th>
                  <th>Branch Code</th>
                  <th>Branch Status</th>
                  <th>Public QR</th>
                  <th>Timezone</th>
                  <th className="col-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredBranches.map((branch) => (
                  <tr
                    key={branch.id}
                    className="clickable-row"
                    onClick={() => openBranch(branch)}
                  >
                    <td>
                      <div className="table-branch">
                        <div className="branch-symbol">
                          <Building2 size={15} />
                        </div>
                        <div>
                          <strong>{branch.name}</strong>
                        </div>
                      </div>
                    </td>

                    <td>
                      <span className="code-pill" title={branch.code}>{branch.code}</span>
                    </td>

                    <td>
                      <Badge
                        variant={
                          branch.status === 'active'
                            ? 'blue'
                            : branch.status === 'maintenance'
                            ? 'amber'
                            : 'red'
                        }
                      >
                        {branch.status.toUpperCase()}
                      </Badge>
                    </td>

                    <td>
                      <Badge variant={branch.qr_tracking_enabled !== false ? 'green' : 'gray'}>
                        <QrCode size={11} />
                        {branch.qr_tracking_enabled !== false ? 'ENABLED' : 'DISABLED'}
                      </Badge>
                    </td>

                    <td>
                      <div className="timezone-cell">
                        <Globe size={13} />
                        <span>{branch.timezone}</span>
                      </div>
                    </td>

                    <td className="col-right">
                      <div className="table-actions">
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          onClick={(e) => {
                            e.stopPropagation();
                            openBranch(branch);
                          }}
                        >
                          Open Detail <ArrowRight size={12} />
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
                          <ExternalLink size={12} /> New Tab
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
  );
}
