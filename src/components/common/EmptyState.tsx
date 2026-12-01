import type { ReactNode } from 'react';

interface EmptyStateProps {
  icon: ReactNode;
  title: string;
  text: string;
  action?: ReactNode;
  compact?: boolean;
}

export function EmptyState({ icon, title, text, action, compact = false }: EmptyStateProps) {
  return (
    <div className={`empty-state ${compact ? 'compact' : ''}`}>
      <div className="empty-icon" aria-hidden="true">{icon}</div>
      <strong className="empty-title">{title}</strong>
      <p className="empty-desc">{text}</p>
      {action && <div className="empty-action-wrap">{action}</div>}
    </div>
  );
}
