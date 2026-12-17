import { useEffect, useState } from 'react';
import { Activity } from 'lucide-react';
import type { CounterMonitoring, CounterHistoryEvent } from '../../lib/types';
import { loadCounterHistory } from '../../lib/data';
import { Modal } from '../common/Modal';
import { Badge } from '../common/Badge';
import { Skeleton } from '../common/LoadingSkeleton';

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

  const offlineLabel = (() => {
    if (counter.is_online) return 'Active';
    let secs: number | null =
      typeof counter.offline_duration_seconds === 'number' && Number.isFinite(counter.offline_duration_seconds)
        ? counter.offline_duration_seconds
        : null;
    if (secs === null && counter.last_seen_at) {
      const ts = new Date(counter.last_seen_at).getTime();
      if (Number.isFinite(ts)) {
        secs = Math.max(0, Math.floor((Date.now() - ts) / 1000));
      }
    }
    if (secs === null) return 'Offline';
    const mins = Math.floor(secs / 60);
    if (mins < 60) return `${mins}m ago`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours}h ago`;
    return `${Math.floor(hours / 24)}d ago`;
  })();

  return (
    <Modal
      isOpen={true}
      onClose={onClose}
      title={`${counter.counter_name} (#${counter.counter_number})`}
      subtitle={`Branch: ${counter.branch_name} · Dept: ${counter.department_name} (${counter.department_prefix})`}
      maxWidth="720px"
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
        {/* Status & Key Parameters */}
        <div className="card-kpi-row">
          <div className="card-kpi-item">
            <strong>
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
            <strong style={{ fontSize: 16, color: 'var(--accent-primary)' }}>
              {counter.current_ticket_number || 'None'}
            </strong>
            <span>Current Ticket</span>
          </div>
          <div className="card-kpi-item">
            <strong style={{ fontSize: 14 }}>
              {counter.operator_username || 'Unassigned'}
            </strong>
            <span>Operator</span>
          </div>
          <div className="card-kpi-item">
            <strong style={{ fontSize: 14, color: counter.is_online ? 'var(--green-text)' : 'var(--red-text)' }}>
              {offlineLabel}
            </strong>
            <span>Last Heartbeat</span>
          </div>
        </div>

        {/* Telemetry Summary */}
        <div className="modal-kv-panel">
          <div className="modal-kv-row">
            <span className="text-muted">Last Activity Timestamp</span>
            <strong className="mono" style={{ color: 'var(--navy-900)' }}>
              {new Date(counter.last_seen_at).toLocaleString('en-PK', { timeZone: 'Asia/Karachi' })}
            </strong>
          </div>
          <div className="modal-kv-row">
            <span className="text-muted">Hardware Connectivity</span>
            <span style={{ color: counter.is_online ? 'var(--green-text)' : 'var(--amber-text)', fontWeight: 600 }}>
              {counter.is_online ? 'Connected (Heartbeat fresh)' : 'Inactive / Awaiting operator check-in'}
            </span>
          </div>
        </div>

        {/* Transition History Trail */}
        <div className="detail-section">
          <h4>
            <Activity size={15} /> Status Transitions &amp; Operational Events
          </h4>
          {loading ? (
            <Skeleton height="64px" borderRadius="8px" />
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
                      Operator: <strong style={{ color: 'var(--navy-900)' }}>{evt.actor?.username || 'System'}</strong>
                    </div>
                    {typeof evt.payload?.status === 'string' && (
                      <div>
                        Status transition: <span style={{ color: 'var(--accent-primary)', fontWeight: 600 }}>{String(evt.payload.status)}</span>
                      </div>
                    )}
                    {Boolean(evt.payload?.current_ticket_number) && (
                      <div>
                        Ticket called: <span style={{ color: 'var(--amber-text)', fontWeight: 600 }}>{String(evt.payload.current_ticket_number)}</span>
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
        <button type="button" className="btn btn-secondary" onClick={onClose}>
          Close
        </button>
      </div>
    </Modal>
  );
}
