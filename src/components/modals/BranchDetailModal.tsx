import { useEffect, useState } from 'react';
import { Building2, Cpu, Monitor, Radio, Layers, X } from 'lucide-react';
import type { BranchMonitoringCard, BranchInstallation, CounterMonitoring, DepartmentMonitoring } from '../../lib/types';
import { loadBranchInstallations, loadCounterMonitoring, loadDepartmentMonitoring } from '../../lib/data';
import { Badge } from '../common/Badge';

interface BranchDetailModalProps {
  branch: BranchMonitoringCard;
  onClose: () => void;
}

export function BranchDetailModal({ branch, onClose }: BranchDetailModalProps) {
  const [installations, setInstallations] = useState<BranchInstallation[]>([]);
  const [departments, setDepartments] = useState<DepartmentMonitoring[]>([]);
  const [counters, setCounters] = useState<CounterMonitoring[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    async function load() {
      try {
        const [instRes, deptRes, countRes] = await Promise.all([
          loadBranchInstallations(branch.branch_id),
          loadDepartmentMonitoring(branch.branch_id),
          loadCounterMonitoring(branch.branch_id),
        ]);
        if (!active) return;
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
    return () => { active = false; };
  }, [branch.branch_id]);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-container" style={{ maxWidth: 840 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div className="branch-symbol">
              <Building2 size={18} />
            </div>
            <div>
              <h3>{branch.branch_name}</h3>
              <p className="modal-subtitle">
                Code: {branch.branch_code} · Timezone: {branch.timezone} · Branch Status: {branch.branch_status}
              </p>
            </div>
          </div>
          <button className="icon-button" onClick={onClose}>
            <X size={18} />
          </button>
        </div>

        <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
          {/* Connectivity Status Banner */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '12px 16px',
              borderRadius: 8,
              background: branch.is_connected ? 'rgba(83, 214, 160, 0.08)' : 'rgba(229, 115, 115, 0.08)',
              border: `1px solid ${branch.is_connected ? 'rgba(83, 214, 160, 0.25)' : 'rgba(229, 115, 115, 0.25)'}`,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <Radio size={16} color={branch.is_connected ? '#53d6a0' : '#e57373'} />
              <div>
                <strong style={{ color: branch.is_connected ? '#8de6be' : '#f09b9b', fontSize: 12 }}>
                  {branch.is_connected ? 'Branch Online & Synchronized' : 'Branch Offline / Awaiting Heartbeat'}
                </strong>
                <div style={{ fontSize: 10, color: '#7f93ad', marginTop: 2 }}>
                  Last Heartbeat:{' '}
                  {branch.last_heartbeat_at
                    ? new Date(branch.last_heartbeat_at).toLocaleString('en-PK', { timeZone: 'Asia/Karachi' })
                    : 'Never recorded'}{' '}
                  · Last Sync:{' '}
                  {branch.last_ingested_at
                    ? new Date(branch.last_ingested_at).toLocaleString('en-PK', { timeZone: 'Asia/Karachi' })
                    : 'Never recorded'}
                </div>
              </div>
            </div>
            <Badge variant={branch.is_connected ? 'green' : 'red'}>
              {branch.is_connected ? 'CONNECTED' : 'DISCONNECTED'}
            </Badge>
          </div>

          {/* Operational Metrics Grid */}
          <div className="card-kpi-row" style={{ padding: '14px 16px' }}>
            <div className="card-kpi-item">
              <strong style={{ fontSize: 20 }}>{branch.active_tickets}</strong>
              <span>Active In Queue</span>
            </div>
            <div className="card-kpi-item">
              <strong style={{ fontSize: 20, color: '#e0ad65' }}>{branch.waiting_tickets}</strong>
              <span>Waiting</span>
            </div>
            <div className="card-kpi-item">
              <strong style={{ fontSize: 20, color: '#82b9fa' }}>{branch.serving_tickets}</strong>
              <span>Serving</span>
            </div>
            <div className="card-kpi-item">
              <strong style={{ fontSize: 20, color: '#53d6a0' }}>{branch.completed_today}</strong>
              <span>Completed Today</span>
            </div>
          </div>

          {/* Device Installation Section */}
          <div className="detail-section">
            <h4>
              <Cpu size={15} /> Registered Branch Server Installations
            </h4>
            {loading ? (
              <div style={{ padding: 14, color: '#7a8fa9', fontSize: 11 }}>Loading installation records…</div>
            ) : installations.length === 0 ? (
              <div className="empty-mini-state">No server installations registered for this branch.</div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {installations.map((inst) => (
                  <div
                    key={inst.id}
                    style={{
                      background: '#0c1527',
                      border: '1px solid var(--line)',
                      borderRadius: 8,
                      padding: '12px 14px',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                    }}
                  >
                    <div>
                      <strong style={{ color: '#d8e6f6', fontSize: 12 }}>{inst.display_name}</strong>
                      <div style={{ color: '#71849f', fontSize: 10, fontFamily: 'var(--mono)', marginTop: 2 }}>
                        Code: {inst.installation_code} · Key Prefix: {inst.api_key_prefix}*** · IP:{' '}
                        {inst.last_ip_address || '—'}
                      </div>
                    </div>
                    <Badge variant={inst.status === 'active' ? 'green' : inst.status === 'suspended' ? 'amber' : 'red'}>
                      {inst.status}
                    </Badge>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Departments & Physical Counters Grid */}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14 }}>
            {/* Departments */}
            <div className="detail-section">
              <h4>
                <Layers size={15} /> Departments ({departments.length})
              </h4>
              {departments.length === 0 ? (
                <div className="empty-mini-state">No departments registered.</div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {departments.map((dept) => (
                    <div
                      key={dept.department_id}
                      style={{
                        background: '#0c1527',
                        border: '1px solid rgba(155, 177, 213, .08)',
                        borderRadius: 7,
                        padding: '8px 12px',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                      }}
                    >
                      <div>
                        <strong style={{ fontSize: 11, color: '#ceddf0' }}>{dept.department_name}</strong>
                        <span style={{ color: '#6d819b', fontSize: 9, fontFamily: 'var(--mono)', marginLeft: 6 }}>
                          ({dept.department_prefix})
                        </span>
                      </div>
                      <span style={{ fontSize: 10, color: '#82b9fa', fontFamily: 'var(--mono)' }}>
                        {dept.waiting_tickets} waiting
                      </span>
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
              {counters.length === 0 ? (
                <div className="empty-mini-state">No counters active.</div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {counters.map((c) => (
                    <div
                      key={c.counter_id}
                      style={{
                        background: '#0c1527',
                        border: '1px solid rgba(155, 177, 213, .08)',
                        borderRadius: 7,
                        padding: '8px 12px',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                      }}
                    >
                      <div>
                        <strong style={{ fontSize: 11, color: '#ceddf0' }}>{c.counter_name}</strong>
                        <span style={{ color: '#6d819b', fontSize: 9, marginLeft: 6 }}>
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
          <button className="button button-secondary" onClick={onClose}>
            Close Details
          </button>
        </div>
      </div>
    </div>
  );
}
