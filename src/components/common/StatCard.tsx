import type { ReactNode } from 'react';
import { Sparkline } from '../charts/Charts';

interface StatCardProps {
  label: string;
  value: string;
  detail: string;
  icon: ReactNode;
  tone?: 'blue' | 'violet' | 'amber' | 'green' | 'teal' | 'red' | 'slate';
  accent?: 'blue' | 'red' | 'green' | 'amber' | 'slate' | 'none';
  pending?: boolean;
  compactValue?: boolean;
  /** Optional small trend line under the figure. */
  trend?: number[];
  trendColor?: string;
}

export function StatCard({
  label,
  value,
  detail,
  icon,
  tone = 'blue',
  accent = 'none',
  pending,
  compactValue = false,
  trend,
  trendColor,
}: StatCardProps) {
  return (
    <div className={`metric-card ${accent !== 'none' ? `accent-${accent}` : ''}`}>
      <div className="metric-card-body">
        <div className="metric-card-main">
          <span className="metric-label">{label}</span>
          <div className={`metric-value ${pending ? 'pending' : ''} ${compactValue ? 'compact' : ''}`}>{value}</div>
        </div>
        <div className={`metric-icon ${tone}`} aria-hidden="true">
          {icon}
        </div>
      </div>
      {trend && trend.length > 1 && <Sparkline values={trend} color={trendColor} />}
      <div className="metric-detail">
        {pending && <span className="pending-dot" />}
        <span>{detail}</span>
      </div>
    </div>
  );
}
