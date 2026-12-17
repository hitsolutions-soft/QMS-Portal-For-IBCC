import type { BadgeVariant } from '../components/common/Badge';
import type { DispenserState } from './types';

/**
 * Labels for the two independent branch signals:
 * - Server: the branch backend/sync service heartbeat (fresh within 45 s).
 * - Dispenser: whether a Dispenser window is open on the branch, as reported by
 *   a running server. Unknown while the server is offline.
 */
export function serverStatusLabel(isConnected: boolean): { text: string; variant: BadgeVariant } {
  return isConnected
    ? { text: 'SERVER ONLINE', variant: 'green' }
    : { text: 'SERVER OFFLINE', variant: 'red' };
}

export function dispenserStatusLabel(
  state: DispenserState | undefined,
  activeDispensers?: number | null
): { text: string; variant: BadgeVariant; detail: string } {
  switch (state) {
    case 'active': {
      const n = typeof activeDispensers === 'number' && activeDispensers > 1 ? ` (${activeDispensers})` : '';
      return { text: `DISPENSER ACTIVE${n}`, variant: 'teal', detail: 'Dispenser window open' };
    }
    case 'inactive':
      return { text: 'DISPENSER INACTIVE', variant: 'amber', detail: 'No Dispenser window open (server running)' };
    case 'unknown':
      return { text: 'DISPENSER UNKNOWN', variant: 'gray', detail: 'Server offline — Dispenser activity unavailable' };
    default:
      return { text: 'DISPENSER NOT REPORTED', variant: 'gray', detail: 'Branch software does not report Dispenser activity' };
  }
}
