import {
  Settings,
  Clock,
  Globe,
  Building2,
  FileText,
  UserCheck,
} from 'lucide-react';
import type { PortalAccess, PortalRole } from '../lib/types';
import { canConfigureSecurity, roleLabels } from '../lib/permissions';
import { StatCard } from '../components/common/StatCard';
import { PageHeader } from '../components/common/PageHeader';

interface SystemSettingsProps {
  access: PortalAccess;
  roles: PortalRole[];
  sessionEmail: string;
}

export function SystemSettings({ access, roles, sessionEmail }: SystemSettingsProps) {
  const isSuperAdmin = canConfigureSecurity(roles);
  const primaryRoleLabel = roles[0] ? roleLabels[roles[0]] : 'Head Office Staff';
  const activeBranchCount = access.branches.filter((b) => b.status === 'active').length;

  return (
    <div className="module-container">
      <PageHeader
        icon={<Settings size={20} />}
        title="Settings"
        subtitle="IBCC Head Office operational policies, branch scope, and account overview"
      />

      {/* Essential Policy Summary */}
      <div className="metric-grid-3">
        <StatCard
          label="Service Wait Target"
          value="15 min"
          detail="Standard maximum citizen wait threshold"
          icon={<Clock size={18} />}
          tone="blue"
          accent="blue"
        />
        <StatCard
          label="Operating Timezone"
          value="PKT (UTC+5)"
          detail="Asia/Karachi operational calendar"
          icon={<Globe size={18} />}
          tone="teal"
          compactValue
        />
        <StatCard
          label="Branch Network Scope"
          value={`${access.branches.length} Branches`}
          detail={`${activeBranchCount} active in registry`}
          icon={<Building2 size={18} />}
          tone="slate"
          compactValue
        />
      </div>

      {/* 2-Column Operational Policies & Account Summary */}
      <div className="content-grid">
        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>Operational Policies</h2>
              <p>Organization-wide queue service standards and retention rules</p>
            </div>
            <FileText size={16} className="text-muted" />
          </div>

          <div className="settings-table-wrap" style={{ flex: 1 }}>
            <div className="setting-row">
              <div>
                <strong>Target Citizen Wait Time</strong>
                <span>Maximum wait duration before SLA alert</span>
              </div>
              <span className="mono">15 minutes</span>
            </div>

            <div className="setting-row">
              <div>
                <strong>Branch Heartbeat Threshold</strong>
                <span>Time window used to classify Online vs. Offline branches</span>
              </div>
              <span className="mono">45 seconds (5 s heartbeat)</span>
            </div>

            <div className="setting-row">
              <div>
                <strong>Default Regional Timezone</strong>
                <span>Operational date used for daily counts and reports</span>
              </div>
              <span className="mono">Asia/Karachi (PKT)</span>
            </div>

            <div className="setting-row">
              <div>
                <strong>Public QR Tracking Link Expiry</strong>
                <span>Validity duration for citizen receipt tracking links</span>
              </div>
              <span className="mono">4 hours</span>
            </div>

            <div className="setting-row">
              <div>
                <strong>Session Inactivity Timeout</strong>
                <span>Automatic sign-out for unattended workstations</span>
              </div>
              <span className="mono">30 minutes</span>
            </div>

            <div className="setting-row">
              <div>
                <strong>Audit Log Retention</strong>
                <span>Minimum administrative record retention period</span>
              </div>
              <span className="mono">7 years</span>
            </div>
          </div>
        </section>

        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>Account &amp; Portal Overview</h2>
              <p>Current Head Office operator profile and scope</p>
            </div>
            <UserCheck size={16} className="text-muted" />
          </div>

          <div className="settings-table-wrap" style={{ flex: 1 }}>
            <div className="setting-row">
              <div>
                <strong>Signed-in Account</strong>
                <span>Active Head Office portal user</span>
              </div>
              <span className="mono">{sessionEmail}</span>
            </div>

            <div className="setting-row">
              <div>
                <strong>Assigned Role</strong>
                <span>Portal permission tier</span>
              </div>
              <span className="mono">{primaryRoleLabel}</span>
            </div>

            <div className="setting-row">
              <div>
                <strong>Administrative Authority</strong>
                <span>Branch and user configuration capability</span>
              </div>
              <span className="mono">{isSuperAdmin ? 'Full Administration' : 'Standard Access'}</span>
            </div>

            <div className="setting-row">
              <div>
                <strong>Branches in Scope</strong>
                <span>Registered IBCC branches visible to this account</span>
              </div>
              <span className="mono">{access.branches.length} registered</span>
            </div>

            <div className="setting-row">
              <div>
                <strong>Portal Edition</strong>
                <span>IBCC Head Office QMS Portal</span>
              </div>
              <span className="mono">v0.1.0</span>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
