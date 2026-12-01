import { useState, useMemo, useEffect } from 'react';
import {
  Building2,
  Plus,
  Filter,
  Edit2,
  Globe,
  ArrowRight,
  QrCode,
} from 'lucide-react';
import type { Branch, BranchStatus, PortalAccess, PortalRole } from '../lib/types';
import { canManageBranches } from '../lib/permissions';
import { Badge } from '../components/common/Badge';
import { SearchInput } from '../components/common/SearchInput';
import { EmptyState } from '../components/common/EmptyState';
import { BranchDetailPage } from './BranchDetailPage';

interface BranchManagementProps {
  access: PortalAccess;
  roles: PortalRole[];
  hasGlobalAccess: boolean;
  onOpenAddBranch: () => void;
  onEditBranch: (branch: Branch) => void;
  initialSelectedBranchId?: string | null;
}

export function BranchManagement({
  access,
  roles,
  hasGlobalAccess,
  onOpenAddBranch,
  onEditBranch,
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
    return { total, active, maintenance, inactive };
  }, [access.branches]);

  // If a branch is selected, display the dedicated 5-tab BranchDetailPage
  if (selectedBranch) {
    return (
      <BranchDetailPage
        branch={selectedBranch}
        roles={roles}
        hasGlobalAccess={hasGlobalAccess}
        onBack={() => setSelectedBranch(null)}
        onEditBranch={onEditBranch}
      />
    );
  }

  return (
    <div className="module-container">
      {/* Header toolbar */}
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
              onChange={(e) => setStatusFilter(e.target.value as any)}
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
          {canManage && (
            <button className="button button-primary" onClick={onOpenAddBranch}>
              <Plus size={15} /> Register Branch
            </button>
          )}
        </div>
      </div>

      {/* Main Table or Empty State */}
      <section className="panel directory-panel">
        <div className="panel-heading">
          <div>
            <h2>Branch Directory</h2>
            <p>
              {hasGlobalAccess
                ? 'Central organization registry — select a branch to view full operational details'
                : 'Assigned branches permitted by your role-based membership'}
            </p>
          </div>
          <span className="record-count">
            SHOWING {filteredBranches.length} OF {access.branches.length}
          </span>
        </div>

        {filteredBranches.length === 0 ? (
          <EmptyState
            icon={<Building2 size={28} />}
            title={access.branches.length === 0 ? 'No branches found' : 'No matching branches'}
            text={
              access.branches.length === 0
                ? 'No branch records are visible to your account. Contact an administrator to assign a branch or register one above.'
                : `No branch matches "${searchQuery}". Clear your search or change the status filter.`
            }
            action={
              canManage && access.branches.length === 0 ? (
                <button className="button button-primary" onClick={onOpenAddBranch}>
                  <Plus size={14} /> Register First Branch
                </button>
              ) : searchQuery ? (
                <button className="button button-secondary" onClick={() => setSearchQuery('')}>
                  Clear Search
                </button>
              ) : undefined
            }
          />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>BRANCH NAME</th>
                  <th>CODE</th>
                  <th>STATUS</th>
                  <th>PUBLIC QR</th>
                  <th>TIMEZONE</th>
                  <th>MANAGEMENT</th>
                </tr>
              </thead>
              <tbody>
                {filteredBranches.map((branch) => {
                  return (
                    <tr
                      key={branch.id}
                      style={{ cursor: 'pointer' }}
                      onClick={() => setSelectedBranch(branch)}
                    >
                      <td>
                        <div className="table-branch">
                          <div className="branch-symbol">
                            <Building2 size={16} />
                          </div>
                          <div>
                            <strong>{branch.name}</strong>
                            <span className="sub-id">ID: {branch.id.slice(0, 8)}…</span>
                          </div>
                        </div>
                      </td>

                      <td>
                        <span className="code-pill">{branch.code}</span>
                      </td>

                      <td>
                        <Badge
                          variant={
                            branch.status === 'active'
                              ? 'green'
                              : branch.status === 'maintenance'
                              ? 'amber'
                              : 'red'
                          }
                        >
                          {branch.status}
                        </Badge>
                      </td>

                      <td>
                        <Badge variant={branch.qr_tracking_enabled !== false ? 'green' : 'gray'}>
                          <QrCode size={11} style={{ marginRight: 4 }} />
                          {branch.qr_tracking_enabled !== false ? 'ENABLED' : 'DISABLED'}
                        </Badge>
                      </td>

                      <td>
                        <div className="timezone-cell">
                          <Globe size={13} />
                          <span>{branch.timezone}</span>
                        </div>
                      </td>

                      <td>
                        <div style={{ display: 'flex', gap: 8 }}>
                          <button
                            className="btn btn-primary btn-sm"
                            onClick={(e) => {
                              e.stopPropagation();
                              setSelectedBranch(branch);
                            }}
                          >
                            Open Detail <ArrowRight size={13} />
                          </button>
                          {canManage && (
                            <button
                              className="btn btn-secondary btn-sm"
                              onClick={(e) => {
                                e.stopPropagation();
                                onEditBranch(branch);
                              }}
                            >
                              <Edit2 size={13} /> Edit
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        <div className="panel-footnote">
          <Building2 size={14} />
          Click on any branch row to open its dedicated 5-tab Live Operational Detail page.
        </div>
      </section>
    </div>
  );
}
