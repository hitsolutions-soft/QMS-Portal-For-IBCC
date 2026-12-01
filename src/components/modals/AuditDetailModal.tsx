import { Modal } from '../common/Modal';
import type { AuditLog, Branch } from '../../lib/types';
import { Badge } from '../common/Badge';
import { ShieldCheck, Calendar, Activity, Copy, Check } from 'lucide-react';
import { useState } from 'react';

interface AuditDetailModalProps {
  isOpen: boolean;
  onClose: () => void;
  log: AuditLog | null;
  branches: Branch[];
}

export function AuditDetailModal({ isOpen, onClose, log, branches }: AuditDetailModalProps) {
  const [copied, setCopied] = useState(false);

  if (!log) return null;

  const branch = log.branch_id ? branches.find((b) => b.id === log.branch_id) : null;

  function copyJson() {
    if (!log) return;
    navigator.clipboard.writeText(JSON.stringify(log, null, 2));
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  const outcomeVariant: Record<string, 'green' | 'red' | 'amber'> = {
    success: 'green',
    denied: 'red',
    failure: 'red',
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="Audit Event Details"
      subtitle="Immutable cryptographic log entry recorded in the Head Office audit trail"
      maxWidth="640px"
    >
      <div className="audit-detail-content">
        <div className="audit-detail-header">
          <div className="detail-action-pill">
            <Activity size={16} />
            <strong>{log.action.replaceAll('.', ' ')}</strong>
          </div>
          <Badge variant={outcomeVariant[log.outcome] || 'amber'}>
            Outcome: {log.outcome}
          </Badge>
        </div>

        <div className="audit-info-grid">
          <div className="info-cell">
            <span className="info-label">Event UUID</span>
            <span className="info-value mono">{log.id}</span>
          </div>

          <div className="info-cell">
            <span className="info-label">Timestamp (UTC / Local)</span>
            <span className="info-value">
              <Calendar size={13} style={{ display: 'inline', marginRight: '5px' }} />
              {new Date(log.created_at).toLocaleString()}
            </span>
          </div>

          <div className="info-cell">
            <span className="info-label">Actor User ID</span>
            <span className="info-value mono">
              {log.actor_user_id || 'System Process'} ({log.actor_type})
            </span>
          </div>

          <div className="info-cell">
            <span className="info-label">Target Resource</span>
            <span className="info-value">
              {log.resource_type}
              {log.resource_id && <span className="mono"> ({log.resource_id})</span>}
            </span>
          </div>

          <div className="info-cell full-width">
            <span className="info-label">Branch Scope</span>
            <span className="info-value">
              {branch ? (
                <>
                  <strong>{branch.name}</strong> ({branch.code}) — {branch.id}
                </>
              ) : log.branch_id ? (
                <span className="mono">Branch UUID: {log.branch_id}</span>
              ) : (
                'Global Head Office Scope'
              )}
            </span>
          </div>
        </div>

        <div className="audit-payload-section">
          <div className="payload-header">
            <span>EVENT METADATA PAYLOAD (JSON)</span>
            <button className="small-link" onClick={copyJson}>
              {copied ? (
                <>
                  <Check size={13} /> Copied
                </>
              ) : (
                <>
                  <Copy size={13} /> Copy JSON
                </>
              )}
            </button>
          </div>
          <pre className="json-viewer">
            {JSON.stringify(log.metadata, null, 2)}
          </pre>
        </div>

        <div className="immutability-seal">
          <ShieldCheck size={16} />
          <span>
            This record is protected by PostgreSQL append-only triggers. Mutations and deletions are rejected by the database engine.
          </span>
        </div>
      </div>
    </Modal>
  );
}
