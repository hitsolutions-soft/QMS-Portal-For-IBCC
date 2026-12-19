import { useSyncExternalStore } from 'react';
import type { PageId } from './types';

/**
 * Per-browser portal preferences (Settings page). Stored locally only: they
 * change how this workstation presents data, never what the server allows.
 */
export type DateRangePreset = 'today' | 'last_7_days' | 'last_30_days' | 'this_month';

export interface PortalPreferences {
  landingPage: PageId;
  defaultDateRange: DateRangePreset;
  /** Safety-net full refresh of the live dashboard; 0 = realtime updates only. */
  dashboardRefreshSeconds: 0 | 30 | 60 | 120;
  /** Automatic sign-out after this many idle minutes; 0 = never. */
  idleSignOutMinutes: 0 | 15 | 30 | 60;
  tableDensity: 'comfortable' | 'compact';
  /** Number of most recent system log entries loaded. */
  auditLogLimit: 100 | 250 | 500;
}

export const RECOMMENDED_PREFERENCES: PortalPreferences = {
  landingPage: 'dashboard',
  defaultDateRange: 'last_30_days',
  dashboardRefreshSeconds: 60,
  idleSignOutMinutes: 30,
  tableDensity: 'comfortable',
  auditLogLimit: 250,
};

/** Organisational service standard used by reports (matches server SLA metrics). */
export const WAIT_TARGET_SECONDS = 15 * 60;

const STORAGE_KEY = 'qms_portal_preferences';
const listeners = new Set<() => void>();

function sanitize(raw: unknown): PortalPreferences {
  const base = { ...RECOMMENDED_PREFERENCES };
  if (!raw || typeof raw !== 'object') return base;
  const r = raw as Record<string, unknown>;
  const pick = <K extends keyof PortalPreferences>(key: K, allowed: readonly PortalPreferences[K][]) => {
    if (allowed.includes(r[key] as PortalPreferences[K])) base[key] = r[key] as PortalPreferences[K];
  };
  pick('landingPage', ['dashboard', 'branches', 'reports', 'analytics', 'feedback', 'users', 'settings', 'audit']);
  pick('defaultDateRange', ['today', 'last_7_days', 'last_30_days', 'this_month']);
  pick('dashboardRefreshSeconds', [0, 30, 60, 120]);
  pick('idleSignOutMinutes', [0, 15, 30, 60]);
  pick('tableDensity', ['comfortable', 'compact']);
  pick('auditLogLimit', [100, 250, 500]);
  return base;
}

let current: PortalPreferences = (() => {
  try {
    return sanitize(JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? 'null'));
  } catch {
    return { ...RECOMMENDED_PREFERENCES };
  }
})();

function emit() {
  listeners.forEach((l) => l());
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key !== STORAGE_KEY) return;
    try {
      current = sanitize(JSON.parse(event.newValue ?? 'null'));
    } catch {
      current = { ...RECOMMENDED_PREFERENCES };
    }
    emit();
  });
}

export function getPreferences(): PortalPreferences {
  return current;
}

export function updatePreferences(patch: Partial<PortalPreferences>) {
  current = sanitize({ ...current, ...patch });
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(current));
  } catch {
    // Storage unavailable: the change still applies to this page.
  }
  emit();
}

export function usePreferences(): PortalPreferences {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => current,
  );
}
