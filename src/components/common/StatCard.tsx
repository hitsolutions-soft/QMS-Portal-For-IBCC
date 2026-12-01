import type { ReactNode } from 'react';

interface StatCardProps {
  label: string;
  value: string;
  detail: string;
  icon: ReactNode;
  tone?: 'blue' | 'violet' | 'amber' | 'green' | 'teal';
  pending?: boolean;
}

export function StatCard({ label, value, detail, icon, tone = 'blue', pending }: StatCardProps) {
  return (
    <div className="metric-card">
      <div className="metric-top">
        <span className="metric-label">{label}</span>
        <div className={`metric-icon ${tone}`} aria-hidden="true">{icon}</div>
      </div>
      <div className={`metric-value ${pending ? 'pending' : ''}`}>{value}</div>
      <div className="metric-detail">
        {pending && <span className="pending-dot" />}
        <span>{detail}</span>
      </div>
    </div>
  );
}
