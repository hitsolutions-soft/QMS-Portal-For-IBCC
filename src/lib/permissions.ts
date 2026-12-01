import type { PortalRole } from './types';

export const roleLabels: Record<PortalRole, string> = {
  super_admin: 'Super Admin',
  head_office_admin: 'Head Office Admin',
  head_office_auditor: 'Head Office Auditor',
  branch_manager: 'Branch Manager',
  branch_operator: 'Branch Operator',
};

export const roleDescriptions: Record<PortalRole, string> = {
  super_admin: 'Complete administrative authority, user provisioning, global role assignment, and security configuration.',
  head_office_admin: 'Organization-wide management: branch creation/editing, membership assignments, and operational oversight.',
  head_office_auditor: 'Read-only compliance and auditing role with full organization-wide visibility across all branches and logs.',
  branch_manager: 'Branch-level operational oversight, counter management, and isolated branch audit review.',
  branch_operator: 'Branch-level frontline operator access for ticket calling and counter operation within assigned branch.',
};

export function hasGlobalRole(roles: PortalRole[]): boolean {
  return roles.some((r) => r === 'super_admin' || r === 'head_office_admin' || r === 'head_office_auditor');
}

export function canManageBranches(roles: PortalRole[]): boolean {
  return roles.some((r) => r === 'super_admin' || r === 'head_office_admin');
}

export function canManageUsers(roles: PortalRole[]): boolean {
  return roles.some((r) => r === 'super_admin');
}

export function canManageMemberships(roles: PortalRole[]): boolean {
  return roles.some((r) => r === 'super_admin' || r === 'head_office_admin');
}

export function canManageGlobalRoles(roles: PortalRole[]): boolean {
  return roles.some((r) => r === 'super_admin');
}

export function canViewAuditLogs(roles: PortalRole[]): boolean {
  return roles.some((r) =>
    r === 'super_admin' ||
    r === 'head_office_admin' ||
    r === 'head_office_auditor' ||
    r === 'branch_manager'
  );
}

export function canViewSettings(roles: PortalRole[]): boolean {
  return roles.some((r) => r === 'super_admin' || r === 'head_office_admin' || r === 'head_office_auditor');
}

export function canConfigureSecurity(roles: PortalRole[]): boolean {
  return roles.some((r) => r === 'super_admin');
}

export interface PermissionMatrixItem {
  capability: string;
  category: 'Administration' | 'Operations' | 'Auditing' | 'Security';
  super_admin: boolean;
  head_office_admin: boolean;
  head_office_auditor: boolean;
  branch_manager: boolean;
  branch_operator: boolean;
}

export const permissionMatrix: PermissionMatrixItem[] = [
  {
    capability: 'Register & Configure New Branches',
    category: 'Administration',
    super_admin: true,
    head_office_admin: true,
    head_office_auditor: false,
    branch_manager: false,
    branch_operator: false,
  },
  {
    capability: 'Invite New Portal Accounts',
    category: 'Administration',
    super_admin: true,
    head_office_admin: false,
    head_office_auditor: false,
    branch_manager: false,
    branch_operator: false,
  },
  {
    capability: 'Manage Global Roles & Permissions',
    category: 'Administration',
    super_admin: true,
    head_office_admin: false,
    head_office_auditor: false,
    branch_manager: false,
    branch_operator: false,
  },
  {
    capability: 'Assign Branch Staff Memberships',
    category: 'Administration',
    super_admin: true,
    head_office_admin: true,
    head_office_auditor: false,
    branch_manager: false,
    branch_operator: false,
  },
  {
    capability: 'Activate / Deactivate User Accounts',
    category: 'Administration',
    super_admin: true,
    head_office_admin: false,
    head_office_auditor: false,
    branch_manager: false,
    branch_operator: false,
  },
  {
    capability: 'View Organization-Wide Branches',
    category: 'Operations',
    super_admin: true,
    head_office_admin: true,
    head_office_auditor: true,
    branch_manager: false,
    branch_operator: false,
  },
  {
    capability: 'Live Operational Telemetry & Monitoring',
    category: 'Operations',
    super_admin: true,
    head_office_admin: true,
    head_office_auditor: true,
    branch_manager: true,
    branch_operator: true,
  },
  {
    capability: 'Generate System Reports & Analytics',
    category: 'Operations',
    super_admin: true,
    head_office_admin: true,
    head_office_auditor: true,
    branch_manager: true,
    branch_operator: false,
  },
  {
    capability: 'Inspect Global Immutable Audit Logs',
    category: 'Auditing',
    super_admin: true,
    head_office_admin: true,
    head_office_auditor: true,
    branch_manager: false,
    branch_operator: false,
  },
  {
    capability: 'Inspect Assigned Branch Audit Logs',
    category: 'Auditing',
    super_admin: true,
    head_office_admin: true,
    head_office_auditor: true,
    branch_manager: true,
    branch_operator: false,
  },
  {
    capability: 'Manage Security & System Configuration',
    category: 'Security',
    super_admin: true,
    head_office_admin: false,
    head_office_auditor: false,
    branch_manager: false,
    branch_operator: false,
  },
];
