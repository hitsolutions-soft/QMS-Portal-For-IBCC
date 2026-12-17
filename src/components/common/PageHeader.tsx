import type { ReactNode } from 'react';

interface PageHeaderProps {
  icon: ReactNode;
  title: string;
  subtitle: string;
  badge?: ReactNode;
  actions?: ReactNode;
}

export function PageHeader({ icon, title, subtitle, badge, actions }: PageHeaderProps) {
  return (
    <div className="portal-page-header">
      <div className="portal-page-header-left">
        <div className="portal-page-icon" aria-hidden="true">
          {icon}
        </div>
        <div className="portal-page-titles">
          <div className="portal-page-title-row">
            <h1>{title}</h1>
            {badge}
          </div>
          <p>{subtitle}</p>
        </div>
      </div>
      {actions && <div className="portal-page-actions">{actions}</div>}
    </div>
  );
}
