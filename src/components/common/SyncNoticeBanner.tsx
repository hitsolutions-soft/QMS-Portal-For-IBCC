import { Radio } from 'lucide-react';

interface SyncNoticeBannerProps {
  moduleName?: string;
}

export function SyncNoticeBanner({ moduleName }: SyncNoticeBannerProps) {
  return (
    <div className="notice-banner" role="status">
      <div className="notice-icon" aria-hidden="true">
        <Radio size={18} />
      </div>
      <div className="notice-content">
        <strong>Cloud Control Plane Active — Awaiting Branch Synchronization</strong>
        <span>
          {moduleName ? `${moduleName} data is synchronized from branch local outbox events.` : 'Central management and security active.'}{' '}
          Live ticket feeds, counter states and customer telemetry will populate once physical branch QMS nodes connect their event stream.
        </span>
      </div>
      <span className="notice-state">HEAD OFFICE ONLY</span>
    </div>
  );
}
