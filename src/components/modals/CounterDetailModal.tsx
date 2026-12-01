import { useEffect, useState } from 'react';
import { Monitor, Activity, X } from 'lucide-react';
import type { CounterMonitoring, CounterHistoryEvent } from '../../lib/types';
import { loadCounterHistory } from '../../lib/data';
import { Badge } from '../common/Badge';

interface CounterDetailModalProps {
  counter: CounterMonitoring;
  onClose: () => void;
}

export function CounterDetailModal({ counter, onClose }: CounterDetailModalProps) {
  const [history, setHistory] = useState<CounterHistoryEvent[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    async function load() {
      try {
        const events = await loadCounterHistory(counter.counter_id);
        if (active) setHistory(events);
      } catch (err) {
        console.error('Failed to load counter history:', err);
      } finally {
        if (active) setLoading(false);
      }
    }
    void load();
    return () => { active = false; };
  }, [counter.counter_id]);

  const offlineMins = Math.floor(counter.offline_duration_seconds / 60);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-container" style={{ maxWidth: 720 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div className="branch-symbol">
              <Monitor size={18} />
            </div>
            <div>
              <h3>
                {counter.counter_name} (#{counter.counter_number})
              </h3>
              <p className="modal-subtitle">
                Branch: {counter.branch_name} · Dept: {counter.department_name} ({counter.department_prefix})
              </p>
            </div>
          </div>
          <button className="icon-button" onClick={onClose}>
            <X size={18} />
          </button>
        </div>

        <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
          {/* Status & Key Parameters */}
          <div className="card-kpi-row" style={{ padding: '14px 16px' }}>
            <div className="card-kpi-item">
              <strong style={{ fontSize: 16 }}>
                <Badge
                  variant={
                    counter.status === 'serving'
                      ? 'blue'
                      : counter.status === 'online'
                      ? 'green'
                      : counter.status === 'paused'
                      ? 'amber'
                      : 'gray'
                  }
                >
                  {counter.status.toUpperCase()}
                </Badge>
              </strong>
              <span>Current Status</span>
            </div>
            <div className="card-kpi-item">
              <strong style={{ fontSize: 16, color: '#82b9fa' }}>
                {counter.current_ticket_number || 'None'}
              </strong>
              <span>Current Ticket</span>
            </div>
            <div className="card-kpi-item">
              <strong style={{ fontSize: 14, color: '#ceddf0' }}>
                {counter.operator_username || 'Unassigned'}
              </strong>
              <span>Operator</span>
            </div>
            <div className="card-kpi-item">
              <strong style={{ fontSize: 14, color: counter.is_online ? '#53d6a0' : '#e57373' }}>
                {counter.is_online ? 'Active' : `${offlineMins}m ago`}
              </strong>
              <span>Last Heartbeat</span>
            </div>
          </div>

          {/* Telemetry Summary */}
          <div
            style={{
              background: '#0c1527',
              border: '1px solid var(--line)',
              borderRadius: 8,
              padding: '12px 16px',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
              fontSize: 11,
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span style={{ color: '#7f93ad' }}>Last Activity Timestamp:</span>
              <strong style={{ color: '#d0deef', fontFamily: 'var(--mono)' }}>
                {new Date(counter.last_seen_at).toLocaleString('en-PK', { timeZone: 'Asia/Karachi' })}
              </strong>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span style={{ color: '#7f93ad' }}>Hardware Connectivity:</span>
              <span style={{ color: counter.is_online ? '#53d6a0' : '#e0ad65', fontWeight: 600 }}>
                {counter.is_online ? 'Connected (Heartbeat fresh)' : 'Inactive / Awaiting operator check-in'}
              </span>
            </div>
          </div>

          {/* Transition History Trail */}
          <div className="detail-section">
            <h4>
              <Activity size={15} /> Status Transitions & Operational Events
            </h4>
            {loading ? (
              <div style={{ padding: 14, color: '#7a8fa9', fontSize: 11 }}>Loading event stream…</div>
            ) : history.length === 0 ? (
              <div className="empty-mini-state">No historical status transitions recorded for this counter.</div>
            ) : (
              <div className="timeline-feed">
                {history.map((evt) => (
                  <div key={evt.event_id} className="timeline-node">
                    <span className="timeline-marker" />
                    <div className="timeline-header">
                      <strong>{evt.event_type.replace('counter.', '')}</strong>
                      <time>
                        {new Date(evt.occurred_at).toLocaleTimeString('en-PK', {
                          hour: '2-digit',
                          minute: '2-digit',
                          second: '2-digit',
                          timeZone: 'Asia/Karachi',
                        })}
                      </time>
                    </div>
                    <div className="timeline-detail">
                      <div>
                        Operator: <span style={{ color: '#ecf3fe' }}>{evt.actor?.username || 'System'}</span>
                      </div>
                      {typeof evt.payload?.status === 'string' && (
                        <div>
                          Status transition: <span style={{ color: '#82b9fa' }}>{String(evt.payload.status)}</span>
                        </div>
                      )}
                      {Boolean(evt.payload?.current_ticket_number) && (
                        <div>
                          Ticket called: <span style={{ color: '#e0ad65' }}>{String(evt.payload.current_ticket_number)}</span>
                        </div>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        <div className="modal-actions">
          <button className="button button-secondary" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
