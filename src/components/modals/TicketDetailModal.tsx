import { useEffect, useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import type { TicketCentralRecord, TicketAuditEvent } from '../../lib/types';
import { loadTicketAuditTrail } from '../../lib/data';
import { Modal } from '../common/Modal';
import { Badge } from '../common/Badge';

interface TicketDetailModalProps {
  ticket: TicketCentralRecord;
  onClose: () => void;
}

export function TicketDetailModal({ ticket, onClose }: TicketDetailModalProps) {
  const [auditEvents, setAuditEvents] = useState<TicketAuditEvent[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    async function load() {
      try {
        const events = await loadTicketAuditTrail(ticket.ticket_id);
        if (active) setAuditEvents(events);
      } catch (err) {
        console.error('Failed to load ticket audit trail:', err);
      } finally {
        if (active) setLoading(false);
      }
    }
    void load();
    return () => { active = false; };
  }, [ticket.ticket_id]);

  function getStatusVariant(st: string): 'blue' | 'green' | 'amber' | 'red' | 'gray' {
    switch (st) {
      case 'completed': return 'green';
      case 'serving': return 'blue';
      case 'called': return 'amber';
      case 'waiting': return 'amber';
      case 'cancelled':
      case 'skipped': return 'red';
      default: return 'gray';
    }
  }

  // Calculate wait and service duration
  const issuedTime = new Date(ticket.issued_at).getTime();
  const calledTime = ticket.called_at ? new Date(ticket.called_at).getTime() : null;
  const servedTime = ticket.served_at ? new Date(ticket.served_at).getTime() : null;
  const completedTime = ticket.completed_at ? new Date(ticket.completed_at).getTime() : null;

  const waitSeconds = calledTime ? Math.max(0, Math.floor((calledTime - issuedTime) / 1000)) : null;
  const serviceSeconds = (servedTime && completedTime) ? Math.max(0, Math.floor((completedTime - servedTime) / 1000)) : null;

  return (
    <Modal
      isOpen={true}
      onClose={onClose}
      title={`Ticket ${ticket.ticket_number}`}
      subtitle={`Branch: ${ticket.branch_name} · Dept: ${ticket.department_name} (${ticket.department_prefix})`}
      maxWidth="760px"
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
        {/* Status & Key Parameters */}
        <div className="card-kpi-row" style={{ padding: '14px 16px', background: 'var(--bg-subtle)', borderRadius: 'var(--radius-lg)', border: '1px solid var(--border-light)' }}>
          <div className="card-kpi-item">
            <strong style={{ fontSize: 16 }}>
              <Badge variant={getStatusVariant(ticket.status)}>
                {ticket.status.toUpperCase()}
              </Badge>
            </strong>
            <span>Current Status</span>
          </div>
          <div className="card-kpi-item">
            <strong style={{ fontSize: 16, color: 'var(--accent-primary)' }}>
              {ticket.counter_name !== '—' ? ticket.counter_name : 'None'}
            </strong>
            <span>Counter</span>
          </div>
          <div className="card-kpi-item">
            <strong style={{ fontSize: 16, color: 'var(--amber-text)' }}>
              {waitSeconds !== null ? `${waitSeconds}s` : '—'}
            </strong>
            <span>Wait Duration</span>
          </div>
          <div className="card-kpi-item">
            <strong style={{ fontSize: 16, color: 'var(--green-text)' }}>
              {serviceSeconds !== null ? `${serviceSeconds}s` : '—'}
            </strong>
            <span>Service Duration</span>
          </div>
        </div>

        {/* Timestamps Panel */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(4, 1fr)',
            gap: 10,
            background: 'var(--bg-subtle)',
            border: '1px solid var(--border-light)',
            borderRadius: 'var(--radius-md)',
            padding: '12px 14px',
            fontSize: 11,
          }}
        >
          <div>
            <div style={{ color: 'var(--text-muted)', textTransform: 'uppercase', fontSize: 10, fontFamily: 'var(--mono)', fontWeight: 600 }}>
              1. ISSUED
            </div>
            <strong style={{ color: 'var(--navy-900)', display: 'block', marginTop: 4 }}>
              {new Date(ticket.issued_at).toLocaleTimeString('en-PK', { timeZone: 'Asia/Karachi' })}
            </strong>
          </div>
          <div>
            <div style={{ color: 'var(--text-muted)', textTransform: 'uppercase', fontSize: 10, fontFamily: 'var(--mono)', fontWeight: 600 }}>
              2. CALLED
            </div>
            <strong style={{ color: 'var(--navy-900)', display: 'block', marginTop: 4 }}>
              {ticket.called_at ? new Date(ticket.called_at).toLocaleTimeString('en-PK', { timeZone: 'Asia/Karachi' }) : '—'}
            </strong>
          </div>
          <div>
            <div style={{ color: 'var(--text-muted)', textTransform: 'uppercase', fontSize: 10, fontFamily: 'var(--mono)', fontWeight: 600 }}>
              3. SERVED
            </div>
            <strong style={{ color: 'var(--navy-900)', display: 'block', marginTop: 4 }}>
              {ticket.served_at ? new Date(ticket.served_at).toLocaleTimeString('en-PK', { timeZone: 'Asia/Karachi' }) : '—'}
            </strong>
          </div>
          <div>
            <div style={{ color: 'var(--text-muted)', textTransform: 'uppercase', fontSize: 10, fontFamily: 'var(--mono)', fontWeight: 600 }}>
              4. COMPLETED
            </div>
            <strong style={{ color: 'var(--navy-900)', display: 'block', marginTop: 4 }}>
              {ticket.completed_at ? new Date(ticket.completed_at).toLocaleTimeString('en-PK', { timeZone: 'Asia/Karachi' }) : '—'}
            </strong>
          </div>
        </div>

        {/* Immutable Audit Trail Timeline */}
        <div className="detail-section">
          <h4 style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 700, color: 'var(--navy-900)', margin: '0 0 12px' }}>
            <ShieldCheck size={16} style={{ color: 'var(--accent-primary)' }} /> Cryptographic Lifecycle Event Journal
          </h4>
          {loading ? (
            <div style={{ padding: 14, color: 'var(--text-muted)', fontSize: 12 }}>Reconstructing audit timeline…</div>
          ) : auditEvents.length === 0 ? (
            <div className="empty-mini-state" style={{ padding: 16, textAlign: 'center', color: 'var(--text-muted)', background: 'var(--bg-subtle)', borderRadius: 'var(--radius-md)', fontSize: 12 }}>
              No individual ingested event records found for this ticket (initial sync batch).
            </div>
          ) : (
            <div className="timeline-feed">
              {auditEvents.map((evt) => {
                const subType = evt.event_type.replace('ticket.', '');
                return (
                  <div key={evt.event_id} className="timeline-node">
                    <span className={`timeline-marker ${subType}`} />
                    <div className="timeline-header">
                      <strong>{evt.event_type}</strong>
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
                        Actor: <span style={{ color: 'var(--navy-900)', fontWeight: 600 }}>{evt.actor?.username || evt.actor?.type || 'branch_device'}</span>
                      </div>
                      {Boolean(evt.payload?.transfer_reason) && (
                        <div style={{ color: 'var(--accent-primary)' }}>
                          Transfer Reason: {String(evt.payload.transfer_reason)}
                        </div>
                      )}
                      {Boolean(evt.payload?.cancel_reason) && (
                        <div style={{ color: 'var(--danger-text)' }}>
                          Cancellation Reason: {String(evt.payload.cancel_reason)}
                        </div>
                      )}
                      {Boolean(evt.payload?.hold_reason) && (
                        <div style={{ color: 'var(--amber-text)' }}>
                          Hold Reason: {String(evt.payload.hold_reason)}
                        </div>
                      )}
                      {Boolean(evt.payload?.cleared_reason) && (
                        <div style={{ color: 'var(--text-secondary)' }}>
                          Cleared Reason: {String(evt.payload.cleared_reason)}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      <div className="modal-actions" style={{ marginTop: 20 }}>
        <button className="button button-secondary" onClick={onClose}>
          Close
        </button>
      </div>
    </Modal>
  );
}
