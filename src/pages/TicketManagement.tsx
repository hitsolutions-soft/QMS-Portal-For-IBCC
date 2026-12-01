import { useEffect, useState, useRef } from 'react';
import {
  ClipboardList,
  Building2,
  Filter,
  Eye,
  RefreshCw,
  Layers,
} from 'lucide-react';
import type {
  PortalAccess,
  TicketCentralRecord,
  DepartmentMonitoring,
} from '../lib/types';
import {
  loadTicketCentralRegistry,
  loadDepartmentMonitoring,
} from '../lib/data';
import { supabase } from '../lib/supabase';
import { SearchInput } from '../components/common/SearchInput';
import { Badge } from '../components/common/Badge';
import { EmptyState } from '../components/common/EmptyState';
import { TicketDetailModal } from '../components/modals/TicketDetailModal';

interface TicketManagementProps {
  access: PortalAccess;
  hasGlobalAccess: boolean;
}

export function TicketManagement({ access, hasGlobalAccess: _hasGlobalAccess }: TicketManagementProps) {
  const [selectedBranchId, setSelectedBranchId] = useState<string>('all');
  const [selectedDepartmentId, setSelectedDepartmentId] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [ticketSearch, setTicketSearch] = useState('');

  const [departments, setDepartments] = useState<DepartmentMonitoring[]>([]);
  const [tickets, setTickets] = useState<TicketCentralRecord[]>([]);
  const [totalRecords, setTotalRecords] = useState(0);

  const [page, setPage] = useState(0);
  const pageSize = 25;

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [selectedTicketForModal, setSelectedTicketForModal] = useState<TicketCentralRecord | null>(null);

  const isMountedRef = useRef(true);

  async function loadTickets(silent = false) {
    if (!silent) setRefreshing(true);
    try {
      const bFilter = selectedBranchId === 'all' ? undefined : selectedBranchId;
      const dFilter = selectedDepartmentId === 'all' ? undefined : selectedDepartmentId;

      const [ticketResult, deptResult] = await Promise.all([
        loadTicketCentralRegistry({
          branchId: bFilter,
          departmentId: dFilter,
          status: statusFilter,
          search: ticketSearch,
          limit: pageSize,
          offset: page * pageSize,
        }),
        loadDepartmentMonitoring(bFilter),
      ]);

      if (isMountedRef.current) {
        setTickets(ticketResult.records);
        setTotalRecords(ticketResult.total);
        setDepartments(deptResult);
      }
    } catch (err) {
      console.error('Failed to load tickets:', err);
    } finally {
      if (isMountedRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }

  // Load and subscribe to Realtime
  useEffect(() => {
    isMountedRef.current = true;
    void loadTickets();

    if (!supabase) return;

    const channel = supabase
      .channel('ticket-registry-realtime')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'branch_current_tickets' }, () => {
        void loadTickets(true);
      })
      .subscribe();

    return () => {
      isMountedRef.current = false;
      if (supabase) void supabase.removeChannel(channel);
    };
  }, [selectedBranchId, selectedDepartmentId, statusFilter, ticketSearch, page]);

  // Reset page when filters change
  function handleBranchChange(bId: string) {
    setSelectedBranchId(bId);
    setSelectedDepartmentId('all');
    setPage(0);
  }

  function handleSearchChange(text: string) {
    setTicketSearch(text);
    setPage(0);
  }

  function getStatusVariant(st: string): 'blue' | 'green' | 'amber' | 'red' | 'gray' {
    switch (st) {
      case 'completed': return 'green';
      case 'serving': return 'blue';
      case 'called':
      case 'waiting': return 'amber';
      case 'cancelled':
      case 'skipped': return 'red';
      default: return 'gray';
    }
  }

  const totalPages = Math.ceil(totalRecords / pageSize);

  return (
    <div className="module-container">
      {/* Filter and Query Toolbar */}
      <div className="toolbar-card">
        <div className="toolbar-left">
          <SearchInput
            value={ticketSearch}
            onChange={handleSearchChange}
            placeholder="Search ticket number, department, or keyword…"
            className="filter-search"
          />

          {/* Branch Filter */}
          <div className="filter-select-wrap">
            <Building2 size={14} className="filter-icon" />
            <select
              value={selectedBranchId}
              onChange={(e) => handleBranchChange(e.target.value)}
              className="toolbar-select"
            >
              <option value="all">All Accessible Branches ({access.branches.length})</option>
              {access.branches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name} ({b.code})
                </option>
              ))}
            </select>
          </div>

          {/* Department Filter */}
          <div className="filter-select-wrap">
            <Layers size={14} className="filter-icon" />
            <select
              value={selectedDepartmentId}
              onChange={(e) => {
                setSelectedDepartmentId(e.target.value);
                setPage(0);
              }}
              className="toolbar-select"
            >
              <option value="all">All Departments ({departments.length})</option>
              {departments.map((d) => (
                <option key={d.department_id} value={d.department_id}>
                  {d.department_name} ({d.department_prefix})
                </option>
              ))}
            </select>
          </div>

          {/* Status Filter */}
          <div className="filter-select-wrap">
            <Filter size={14} className="filter-icon" />
            <select
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value);
                setPage(0);
              }}
              className="toolbar-select"
            >
              <option value="all">All Lifecycle States</option>
              <option value="waiting">Waiting in Queue</option>
              <option value="called">Called to Counter</option>
              <option value="serving">Currently Serving</option>
              <option value="completed">Completed</option>
              <option value="skipped">Skipped (No-Show)</option>
              <option value="held">Held (Pending Action)</option>
              <option value="transferred">Transferred</option>
              <option value="cancelled">Cancelled</option>
              <option value="cleared">Cleared Sweep</option>
            </select>
          </div>
        </div>

        <div className="toolbar-right">
          <button
            className="icon-button"
            title="Refresh ticket registry"
            onClick={() => void loadTickets()}
            disabled={refreshing}
          >
            <RefreshCw size={14} className={refreshing ? 'spin' : ''} />
          </button>
          <Badge variant="blue">{totalRecords} RECORDS</Badge>
        </div>
      </div>

      {/* Main Ticket Registry Section */}
      <section className="panel directory-panel">
        <div className="panel-heading">
          <div>
            <h2>Central Ticket Operational Registry</h2>
            <p>Real-time searchable record of citizen tickets across all regional branches</p>
          </div>
          <span className="record-count">
            SHOWING {tickets.length} OF {totalRecords} RECORDS
          </span>
        </div>

        {loading ? (
          <div style={{ padding: 40, textAlign: 'center', color: '#7a8fa9' }}>
            Querying live centralized ticket projections…
          </div>
        ) : tickets.length === 0 ? (
          <EmptyState
            icon={<ClipboardList size={32} />}
            title="No Tickets Found"
            text="No synchronized tickets match the current search filters. Check another branch or status filter."
          />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>TICKET #</th>
                  <th>BRANCH</th>
                  <th>DEPARTMENT</th>
                  <th>STATUS</th>
                  <th>COUNTER</th>
                  <th>CALLS</th>
                  <th>ISSUED AT</th>
                  <th>CALLED AT</th>
                  <th>COMPLETED AT</th>
                  <th style={{ textAlign: 'right' }}>ACTIONS</th>
                </tr>
              </thead>
              <tbody>
                {tickets.map((t) => (
                  <tr
                    key={`${t.branch_id}-${t.ticket_id}`}
                    onClick={() => setSelectedTicketForModal(t)}
                    style={{ cursor: 'pointer' }}
                  >
                    <td>
                      <span className="code-pill" style={{ fontWeight: 800 }}>
                        {t.ticket_number}
                      </span>
                    </td>
                    <td>
                      <strong style={{ color: '#d8e6f6', fontSize: 11 }}>{t.branch_name}</strong>
                    </td>
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <span>{t.department_name}</span>
                        <span style={{ fontSize: 9, color: '#6d819b', fontFamily: 'var(--mono)' }}>
                          [{t.department_prefix}]
                        </span>
                      </div>
                    </td>
                    <td>
                      <Badge variant={getStatusVariant(t.status)}>
                        {t.status.toUpperCase()}
                      </Badge>
                    </td>
                    <td>
                      <span style={{ fontFamily: 'var(--mono)', fontSize: 10 }}>
                        {t.counter_name}
                      </span>
                    </td>
                    <td style={{ fontFamily: 'var(--mono)', fontSize: 10 }}>
                      {t.call_count}
                    </td>
                    <td style={{ fontFamily: 'var(--mono)', fontSize: 10, color: '#8b9bb2' }}>
                      {new Date(t.issued_at).toLocaleTimeString('en-PK', {
                        hour: '2-digit',
                        minute: '2-digit',
                        second: '2-digit',
                        timeZone: 'Asia/Karachi',
                      })}
                    </td>
                    <td style={{ fontFamily: 'var(--mono)', fontSize: 10, color: '#8b9bb2' }}>
                      {t.called_at
                        ? new Date(t.called_at).toLocaleTimeString('en-PK', {
                            hour: '2-digit',
                            minute: '2-digit',
                            second: '2-digit',
                            timeZone: 'Asia/Karachi',
                          })
                        : '—'}
                    </td>
                    <td style={{ fontFamily: 'var(--mono)', fontSize: 10, color: '#8b9bb2' }}>
                      {t.completed_at
                        ? new Date(t.completed_at).toLocaleTimeString('en-PK', {
                            hour: '2-digit',
                            minute: '2-digit',
                            second: '2-digit',
                            timeZone: 'Asia/Karachi',
                          })
                        : '—'}
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <button
                        className="small-btn button-secondary"
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedTicketForModal(t);
                        }}
                      >
                        <Eye size={12} /> Audit Trail
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* Pagination Bar */}
        {totalRecords > pageSize && (
          <div className="pagination-bar">
            <span>
              Page {page + 1} of {Math.max(1, totalPages)} ({totalRecords} total tickets)
            </span>
            <div className="pagination-controls">
              <button
                className="button button-secondary small-btn"
                disabled={page === 0}
                onClick={() => setPage((p) => Math.max(0, p - 1))}
              >
                Previous
              </button>
              <button
                className="button button-secondary small-btn"
                disabled={page >= totalPages - 1}
                onClick={() => setPage((p) => p + 1)}
              >
                Next
              </button>
            </div>
          </div>
        )}

        <div className="panel-footnote">
          <ClipboardList size={14} />
          Centralized ticket records update in real time as local branch kiosks issue tickets and desk operators execute state transitions. Click any ticket to inspect its immutable cryptographic lifecycle audit trail.
        </div>
      </section>

      {/* Ticket Detail & Audit Trail Modal */}
      {selectedTicketForModal && (
        <TicketDetailModal
          ticket={selectedTicketForModal}
          onClose={() => setSelectedTicketForModal(null)}
        />
      )}
    </div>
  );
}
