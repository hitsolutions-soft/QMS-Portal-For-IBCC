import { AlertOctagon, AlertTriangle, CheckCircle2, Info } from 'lucide-react';
import type { Finding } from '../../lib/insights';

const severityMeta = {
  critical: { icon: AlertOctagon, label: 'Action required' },
  warning: { icon: AlertTriangle, label: 'Needs attention' },
  info: { icon: Info, label: 'For review' },
  good: { icon: CheckCircle2, label: 'Good practice' },
} as const;

interface FindingsListProps {
  findings: Finding[];
  emptyText?: string;
  limit?: number;
  onOpenBranch?: (branchId: string) => void;
}

export function FindingsList({ findings, emptyText = 'No issues found for the selected period.', limit, onOpenBranch }: FindingsListProps) {
  if (findings.length === 0) {
    return (
      <div className="finding-empty">
        <CheckCircle2 size={16} />
        <span>{emptyText}</span>
      </div>
    );
  }
  const shown = limit ? findings.slice(0, limit) : findings;
  return (
    <ul className="finding-list">
      {shown.map((f) => {
        const meta = severityMeta[f.severity];
        const Icon = meta.icon;
        return (
          <li key={f.id} className={`finding finding-${f.severity}`}>
            <span className="finding-icon" aria-hidden="true">
              <Icon size={15} />
            </span>
            <div className="finding-body">
              <div className="finding-head">
                <strong>{f.title}</strong>
                <span className="finding-tag">{meta.label}</span>
              </div>
              <p>{f.detail}</p>
              <p className="finding-action">
                <span>Recommendation:</span> {f.action}
              </p>
            </div>
            {f.branchId && onOpenBranch && (
              <button type="button" className="btn btn-ghost btn-sm finding-open" onClick={() => onOpenBranch(f.branchId!)}>
                View branch
              </button>
            )}
          </li>
        );
      })}
      {limit && findings.length > limit && (
        <li className="finding-more">+ {findings.length - limit} more in Analytics</li>
      )}
    </ul>
  );
}
