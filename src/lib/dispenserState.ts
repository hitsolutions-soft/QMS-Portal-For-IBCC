import type { BranchMonitoringCard, DispenserState } from './types';

/** Matches `private.branch_heartbeat_fresh_interval()` (45 s). */
export const UI_ACTIVITY_FRESH_MS = 45_000;

export interface DispenserTelemetryRow {
  installation_id: string;
  ui_activity_reported_at: string | null;
  dispenser_active: boolean | null;
  active_dispensers: number | null;
  dispenser_last_active_at: string | null;
}

/**
 * Derives Dispenser UI activity for a branch card, separately from server connectivity.
 * Both timestamps compared here are Head Office server times, so browser clock skew
 * does not matter. Fails soft: without activity data the result is `not_reported`
 * (or `unknown` while the server is offline).
 */
export function deriveDispenserState(
  card: Pick<BranchMonitoringCard, 'is_connected' | 'last_heartbeat_at'>,
  row: DispenserTelemetryRow | undefined
): DispenserState {
  if (!card.is_connected) return 'unknown';
  if (!row || !row.ui_activity_reported_at || typeof row.dispenser_active !== 'boolean') {
    return 'not_reported';
  }
  const reported = Date.parse(row.ui_activity_reported_at);
  const heartbeat = card.last_heartbeat_at ? Date.parse(card.last_heartbeat_at) : NaN;
  if (Number.isFinite(heartbeat) && heartbeat - reported > UI_ACTIVITY_FRESH_MS) {
    return 'not_reported';
  }
  return row.dispenser_active ? 'active' : 'inactive';
}
