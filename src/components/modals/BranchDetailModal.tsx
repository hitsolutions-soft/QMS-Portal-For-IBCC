import { useEffect, useState } from 'react';
import { Cpu, Monitor, Radio, Layers } from 'lucide-react';
import type { BranchMonitoringCard, BranchInstallation, CounterMonitoring, DepartmentMonitoring } from '../../lib/types';
import {
  loadBranchInstallations,
  loadBranchMonitoringCards,
  loadCounterMonitoring,
  loadDepartmentMonitoring,
} from '../../lib/data';
import { Modal } from '../common/Modal';
import { Badge } from '../common/Badge';
import { Skeleton } from '../common/LoadingSkeleton';
import { dispenserStatusLabel } from '../../lib/connectivityLabels';

interface BranchDetailModalProps {
  branch: BranchMonitoringCard;
  onClose: () => void;
}

export function BranchDetailModal({ branch, onClose }: BranchDetailModalProps) {
  const [liveCard, setLiveCard] = useState<BranchMonitoringCard | null>(null);
  const [installations, setInstallations] = useState<BranchInstallation[]>([]);
  const [departments, setDepartments] = useState<DepartmentMonitoring[]>([]);
  const [counters, setCounters] = useState<CounterMonitoring[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    async function load() {
      try {
        const [cardsRes, instRes, deptRes, countRes] = await Promise.all([
          loadBranchMonitoringCards().catch(() => [] as BranchMonitoringCard[]),
          loadBranchInstallations(branch.branch_id),
          loadDepartmentMonitoring(branch.branch_id),
          loadCounterMonitoring(branch.branch_id),
        ]);
        if (!active) return;
        const matched = cardsRes.find((c) => c.branch_id === branch.branch_id) ?? null;
        setLiveCard(matched);
        setInstallations(instRes);
        setDepartments(deptRes);
        setCounters(countRes);
      } catch (err) {
        console.error('Failed to load branch details:', err);
      } finally {
        if (active) setLoading(false);
      }
    }
    void load();
    // Re-read connectivity so a branch that goes silent flips offline while open.
    const timer = setInterval(() => {
      loadBranchMonitoringCards()
        .then((cards) => {
          if (!active) return;
          const matched = cards.find((c) => c.branch_id === branch.branch_id);
          if (matched) setLiveCard(matched);
        })
        .catch(() => {});
    }, 15_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [branch.branch_id]);

  const resolved = liveCard ?? branch;
  const fallbackMetrics = branch as unknown as {
    total_issued?: number;
    total_completed?: number;
  };
  const isConnected = Boolean(resolved.is_connected);
  const subtitleParts = [`Code: ${resolved.branch_code}`];
  if (resolved.timezone) subtitleParts.push(`Timezone: ${resolved.timezone}`);
  if (resolved.branch_status) subtitleParts.push(`Branch Status: ${resolved.branch_status}`);

  const activeTickets =
    typeof resolved.active_tickets === 'number' ? resolved.active_tickets : 0;
  const waitingTickets =
    typeof resolved.waiting_tickets === 'number' ? resolved.waiting_tickets : 0;
  const servingTickets =
    typeof resolved.serving_tickets === 'number' ? resolved.serving_tickets : 0;
  const completedCount =
    typeof resolved.completed_today === 'number'
      ? resolved.completed_today
      : typeof fallbackMetrics.total_completed === 'number'
      ? fallbackMetrics.total_completed
      : 0;

  return (
    <Modal
      isOpen={true}
      onClose={onClose}
      title={resolved.branch_name}
      subtitle={subtitleParts.join(' · ')}
      maxWidth="820px"
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
        {/* Connectivity Status Banner */}
        <div className={`modal-status-banner ${isConnected ? 'online' : 'offline'}`}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <Radio
              size={16}
              color={isConnected ? 'var(--green-text)' : 'var(--red-text)'}
            />
            <div>
              <strong
                style={{
                  color: isConnected ? 'var(--green-text)' : 'var(--red-text)',
                  fontSize: 13,
                  display: 'block',
                }}
              >
                {isConnected ? 'Branch Server Online & Synchronized' : 'Branch Server Offline / Awaiting Heartbeat'}
              </strong>
              <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>
                Dispenser: {dispenserStatusLabel(resolved.dispenser_state, resolved.active_dispensers).detail}
              </div>
              <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>
                Last Heartbeat:{' '}
                {resolved.last_heartbeat_at
                  ? new Date(resolved.last_heartbeat_at).toLocaleString('en-PK', { timeZone: 'Asia/Karachi' })
                  : 'Never recorded'}{' '}
                · Last Sync:{' '}
                {resolved.last_ingested_at
                  ? new Date(resolved.last_ingested_at).toLocaleString('en-PK', { timeZone: 'Asia/Karachi' })
                  : 'Never recorded'}
              </div>
            </div>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 4 }}>
            <Badge variant={isConnected ? 'green' : 'red'} dot>
              {isConnected ? 'SERVER ONLINE' : 'SERVER OFFLINE'}
            </Badge>
            <Badge variant={dispenserStatusLabel(resolved.dispenser_state, resolved.active_dispensers).variant} size="sm">
              {dispenserStatusLabel(resolved.dispenser_state, resolved.active_dispensers).text}
            </Badge>
          </div>
        </div>

        {/* Operational Metrics Grid */}
        <div className="card-kpi-row">
          <div className="card-kpi-item">
            <strong style={{ fontSize: 20 }}>{loading && !liveCard ? '—' : activeTickets}</strong>
            <span>Active In Queue</span>
          </div>
          <div className="card-kpi-item">
            <strong style={{ fontSize: 20, color: 'var(--amber-text)' }}>{loading && !liveCard ? '—' : waitingTickets}</strong>
            <span>Waiting</span>
          </div>
          <div className="card-kpi-item">
            <strong style={{ fontSize: 20, color: 'var(--accent-primary)' }}>{loading && !liveCard ? '—' : servingTickets}</strong>
            <span>Serving</span>
          </div>
          <div className="card-kpi-item">
            <strong style={{ fontSize: 20, color: 'var(--green-text)' }}>{loading && !liveCard ? '—' : completedCount}</strong>
            <span>Completed Today</span>
          </div>
        </div>

        {/* Device Installation Section */}
        <div className="detail-section">
          <h4>
            <Cpu size={15} /> Registered Branch Server Installations
          </h4>
          {loading ? (
            <Skeleton height="54px" borderRadius="8px" />
          ) : installations.length === 0 ? (
            <div className="empty-mini-state">No server installations registered for this branch.</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {installations.map((inst) => (
                <div key={inst.id} className="modal-list-card">
                  <div>
                    <strong style={{ color: 'var(--navy-900)', fontSize: 13 }}>{inst.display_name}</strong>
                    <div className="sub-id">
                      Code: {inst.installation_code} · Key Prefix: {inst.api_key_prefix}*** · IP:{' '}
                      {inst.last_ip_address || '—'}
                    </div>
                  </div>
                  <Badge variant={inst.status === 'active' ? 'green' : inst.status === 'suspended' ? 'amber' : 'red'} dot>
                    {inst.status}
                  </Badge>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Departments & Physical Counters Grid */}
        <div className="modal-split-grid">
          {/* Departments */}
          <div className="detail-section">
            <h4>
              <Layers size={15} /> Departments ({departments.length})
            </h4>
            {loading ? (
              <Skeleton height="46px" borderRadius="8px" />
            ) : departments.length === 0 ? (
              <div className="empty-mini-state">No departments registered.</div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {departments.map((dept) => (
                  <div key={dept.department_id} className="modal-list-card">
                    <div>
                      <strong style={{ fontSize: 12.5, color: 'var(--navy-900)' }}>{dept.department_name}</strong>
                      <span className="code-pill" style={{ marginLeft: 6 }}>
                        {dept.department_prefix}
                      </span>
                    </div>
                    <Badge variant={dept.waiting_tickets > 0 ? 'amber' : 'gray'} size="sm">
                      {dept.waiting_tickets} waiting
                    </Badge>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Counters */}
          <div className="detail-section">
            <h4>
              <Monitor size={15} /> Physical Counters ({counters.length})
            </h4>
            {loading ? (
              <Skeleton height="46px" borderRadius="8px" />
            ) : counters.length === 0 ? (
              <div className="empty-mini-state">No counters active.</div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {counters.map((c) => (
                  <div key={c.counter_id} className="modal-list-card">
                    <div>
                      <strong style={{ fontSize: 12.5, color: 'var(--navy-900)' }}>{c.counter_name}</strong>
                      <span style={{ color: 'var(--text-muted)', fontSize: 11, marginLeft: 6 }}>
                        {c.department_name || 'Unassigned'}
                      </span>
                    </div>
                    <Badge
                      variant={
                        c.status === 'serving'
                          ? 'blue'
                          : c.status === 'online'
                          ? 'green'
                          : c.status === 'paused'
                          ? 'amber'
                          : 'gray'
                      }
                      size="sm"
                    >
                      {c.status}
                    </Badge>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="modal-actions">
        <button type="button" className="btn btn-secondary" onClick={onClose}>
          Close Details
        </button>
      </div>
    </Modal>
  );
}
