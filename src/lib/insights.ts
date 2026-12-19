import type { BranchComparisonRecord, BranchMonitoringCard } from './types';
import { WAIT_TARGET_SECONDS } from './preferences';

export type FindingSeverity = 'critical' | 'warning' | 'info' | 'good';

export interface Finding {
  id: string;
  severity: FindingSeverity;
  branchId?: string;
  title: string;
  detail: string;
  action: string;
}

/** Minimum printed tickets before rate-based rules apply (avoids noise from tiny samples). */
const MIN_SAMPLE = 5;

export function formatMinutes(sec: number | null | undefined): string {
  if (!sec || sec <= 0 || !Number.isFinite(sec)) return '0 min';
  if (sec < 60) return `${Math.round(sec)} s`;
  const m = sec / 60;
  if (m >= 90) return `${(m / 60).toFixed(1)} h`;
  return `${Math.round(m)} min`;
}

export interface NetworkTotals {
  issued: number;
  completed: number;
  skipped: number;
  completionRate: number;
  avgWaitSeconds: number;
}

export function networkTotals(rows: BranchComparisonRecord[]): NetworkTotals {
  const issued = rows.reduce((s, r) => s + r.total_issued, 0);
  const completed = rows.reduce((s, r) => s + r.total_completed, 0);
  const skipped = rows.reduce((s, r) => s + r.total_skipped, 0);
  // Volume-weighted wait so a quiet branch does not skew the network figure.
  const weighted = rows.reduce((s, r) => s + r.avg_wait_seconds * r.total_completed, 0);
  return {
    issued,
    completed,
    skipped,
    completionRate: issued > 0 ? Math.round((completed / issued) * 1000) / 10 : 0,
    avgWaitSeconds: completed > 0 ? weighted / completed : 0,
  };
}

const severityOrder: Record<FindingSeverity, number> = { critical: 0, warning: 1, info: 2, good: 3 };

/**
 * Rule-based operational findings for the branch comparison. Every finding
 * names the branch, the measured figure and a concrete next step.
 */
export function buildBranchFindings(
  rows: BranchComparisonRecord[],
  monitoring: BranchMonitoringCard[] = [],
  periodLabel = 'this period',
  /** Live (today) view: skip completion and idle rules, since tickets are still in progress. */
  live = false,
): Finding[] {
  const findings: Finding[] = [];
  const target = WAIT_TARGET_SECONDS;
  const totals = networkTotals(rows);
  const active = rows.filter((r) => r.total_issued > 0);

  for (const r of rows) {
    const name = r.branch_name;
    if (r.total_issued >= MIN_SAMPLE && r.avg_wait_seconds > target) {
      const ratio = r.avg_wait_seconds / target;
      findings.push({
        id: `wait-${r.branch_id}`,
        severity: ratio >= 1.5 ? 'critical' : 'warning',
        branchId: r.branch_id,
        title: `${name}: average wait above target`,
        detail: `Average wait was ${formatMinutes(r.avg_wait_seconds)} against the 15 min target; ${r.sla_breach_count} visitors waited longer than the target.`,
        action:
          r.peak_hour && r.peak_hour !== 'N/A'
            ? `Open an additional counter during the ${r.peak_hour} peak or move staff from a quieter department.`
            : 'Open an additional counter during peak hours or move staff from a quieter department.',
      });
    } else if (r.total_issued >= MIN_SAMPLE && r.p90_wait_seconds > target * 2) {
      findings.push({
        id: `p90-${r.branch_id}`,
        severity: 'warning',
        branchId: r.branch_id,
        title: `${name}: long waits for some visitors`,
        detail: `The average is within target, but 1 in 10 visitors waited ${formatMinutes(r.p90_wait_seconds)} or more.`,
        action: 'Check whether one department or time slot is causing the backlog and rebalance counters there.',
      });
    }

    if (!live && r.total_issued >= MIN_SAMPLE && r.completion_rate < 80) {
      findings.push({
        id: `completion-${r.branch_id}`,
        severity: r.completion_rate < 60 ? 'critical' : 'warning',
        branchId: r.branch_id,
        title: `${name}: low completion rate`,
        detail: `${r.completion_rate}% of ${r.total_issued} printed tickets were served; ${r.total_skipped} skipped, ${r.total_held} held.`,
        action: 'Review skipped and held tickets with the branch manager and confirm the recall policy for absent visitors.',
      });
    }

    if (!live && r.total_issued === 0) {
      findings.push({
        id: `idle-${r.branch_id}`,
        severity: 'info',
        branchId: r.branch_id,
        title: `${name}: no tickets recorded`,
        detail: `No ticket activity was received from this branch for ${periodLabel}.`,
        action: 'Confirm the branch was open and that its QMS server is installed and synchronising.',
      });
    }
  }

  for (const m of monitoring) {
    if (m.branch_status === 'active' && !m.is_connected) {
      findings.push({
        id: `offline-${m.branch_id}`,
        severity: 'warning',
        branchId: m.branch_id,
        title: `${m.branch_name}: branch server offline`,
        detail: m.last_heartbeat_at
          ? `Last heartbeat received ${new Date(m.last_heartbeat_at).toLocaleString('en-US', { timeZone: 'Asia/Karachi', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })} (PKT).`
          : 'No heartbeat has been received from this branch yet.',
        action: 'Ask the branch to check the server PC, network link and QMS service. Figures will update once it reconnects.',
      });
    }
  }

  if (active.length >= 2 && totals.issued > 0) {
    const busiest = [...active].sort((a, b) => b.total_issued - a.total_issued)[0];
    const share = busiest.total_issued / totals.issued;
    if (share >= 0.5 && active.length >= 3) {
      findings.push({
        id: 'concentration',
        severity: 'info',
        branchId: busiest.branch_id,
        title: `${busiest.branch_name} carries ${Math.round(share * 100)}% of network volume`,
        detail: `${busiest.total_issued} of ${totals.issued} tickets were printed at this branch.`,
        action: 'Plan staffing and counter capacity for this branch first; consider directing visitors to nearby branches.',
      });
    }

    const qualified = active.filter((r) => r.total_issued >= MIN_SAMPLE && r.total_completed > 0);
    if (qualified.length >= 2) {
      const best = [...qualified].sort((a, b) => a.avg_wait_seconds - b.avg_wait_seconds)[0];
      if (best.avg_wait_seconds <= target && best.completion_rate >= 80) {
        findings.push({
          id: 'best',
          severity: 'good',
          branchId: best.branch_id,
          title: `${best.branch_name}: best service performance`,
          detail: `Shortest average wait (${formatMinutes(best.avg_wait_seconds)}) with ${best.completion_rate}% of tickets served.`,
          action: 'Share this branch’s counter scheduling and staffing practice with the other branches.',
        });
      }
    }
  }

  return findings.sort((a, b) => severityOrder[a.severity] - severityOrder[b.severity]);
}

/* -------------------------------------------------------------------------- */
/* Citizen feedback findings                                                  */
/* -------------------------------------------------------------------------- */

export const FEEDBACK_TOPIC_LABELS: Record<string, string> = {
  overall_experience: 'Overall experience',
  service_quality: 'Service quality',
  waiting_time: 'Waiting time',
  staff_behavior: 'Staff behaviour',
  facilities: 'Facilities',
};

const TOPIC_ACTIONS: Record<string, string> = {
  waiting_time: 'Open an extra counter during the peak hour and remind applicants they can follow their turn with the ticket QR code.',
  staff_behavior: 'Review the comments with the branch manager and schedule a short customer-service refresher for counter staff.',
  facilities: 'Inspect the waiting hall (seating, cooling, drinking water, cleanliness) and fix the items raised in the comments.',
  service_quality: 'Check that the document checklist is displayed clearly and that counters give the same guidance on requirements.',
  overall_experience: 'Read the low-rated comments with the branch manager and agree two concrete fixes for this month.',
};

/** Minimum responses before rating-based rules apply to a branch. */
const MIN_FEEDBACK = 3;

export interface BranchFeedbackRow {
  branchId: string;
  branchName: string;
  responses: number;
  avgRating: number;
  satisfiedPct: number;
  poor: number;
}

export interface FeedbackItemLite {
  branch_id: string;
  branch_name: string;
  rating: number | null;
  categories: string[];
  is_complaint?: boolean;
}

export function buildFeedbackFindings(rows: BranchFeedbackRow[], items: FeedbackItemLite[], periodLabel = 'this period'): Finding[] {
  const findings: Finding[] = [];

  for (const r of rows) {
    if (r.responses < MIN_FEEDBACK) continue;
    if (r.avgRating < 3.8) {
      const critical = r.avgRating < 3;
      findings.push({
        id: `fb-low-${r.branchId}`,
        severity: critical ? 'critical' : 'warning',
        branchId: r.branchId,
        title: `${r.branchName}: average rating ${r.avgRating.toFixed(1)} / 5`,
        detail: `${r.responses} responses ${periodLabel}; ${r.poor} rated 1–2 stars. Target is 4.0 or higher.`,
        action: 'Read the low-rated comments with the branch manager and agree corrective actions this week.',
      });
    } else if (r.poor / r.responses >= 0.2) {
      findings.push({
        id: `fb-poor-${r.branchId}`,
        severity: 'warning',
        branchId: r.branchId,
        title: `${r.branchName}: ${Math.round((r.poor / r.responses) * 100)}% poor ratings`,
        detail: `${r.poor} of ${r.responses} applicants rated the visit 1–2 stars ${periodLabel}, although the average is acceptable.`,
        action: 'Look for a repeated cause in the poor ratings (a specific counter, time of day or document issue).',
      });
    }
  }

  // Most common topic among poor ratings, network-wide or for the selected branch.
  const poorItems = items.filter((i) => i.rating !== null && i.rating <= 2);
  if (poorItems.length >= 2) {
    const counts = new Map<string, number>();
    for (const item of poorItems) for (const c of item.categories) counts.set(c, (counts.get(c) ?? 0) + 1);
    const [topic, count] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0] ?? [];
    if (topic && count >= 2) {
      findings.push({
        id: `fb-topic-${topic}`,
        severity: 'warning',
        title: `${FEEDBACK_TOPIC_LABELS[topic] ?? topic} is the most common reason for poor ratings`,
        detail: `${count} of ${poorItems.length} poor ratings ${periodLabel} mention ${(FEEDBACK_TOPIC_LABELS[topic] ?? topic).toLowerCase()}.`,
        action: TOPIC_ACTIONS[topic] ?? TOPIC_ACTIONS.overall_experience,
      });
    }
  }

  const complaints = items.filter((i) => i.is_complaint);
  if (complaints.length > 0) {
    const branches = new Set(complaints.map((c) => c.branch_name));
    findings.push({
      id: 'fb-complaints',
      severity: complaints.length >= 3 ? 'critical' : 'warning',
      title: `${complaints.length} formal complaint${complaints.length === 1 ? '' : 's'} received`,
      detail: `From ${[...branches].slice(0, 3).join(', ')}${branches.size > 3 ? ` and ${branches.size - 3} more` : ''} ${periodLabel}.`,
      action: 'Have the branch manager review each complaint and respond within two working days.',
    });
  }

  const silent = rows.filter((r) => r.responses === 0);
  if (silent.length > 0 && rows.length > 1) {
    findings.push({
      id: 'fb-silent',
      severity: 'info',
      title: `No feedback from ${silent.length} branch${silent.length === 1 ? '' : 'es'}`,
      detail: `${silent.slice(0, 3).map((r) => r.branchName).join(', ')}${silent.length > 3 ? ` and ${silent.length - 3} more` : ''} received no responses ${periodLabel}.`,
      action: 'Display the feedback QR poster at counters and in the waiting hall, and ask counter staff to mention it.',
    });
  }

  const best = rows
    .filter((r) => r.responses >= MIN_FEEDBACK && r.avgRating >= 4.3)
    .sort((a, b) => b.avgRating - a.avgRating || b.responses - a.responses)[0];
  if (best) {
    findings.push({
      id: `fb-best-${best.branchId}`,
      severity: 'good',
      branchId: best.branchId,
      title: `${best.branchName} has the highest satisfaction (${best.avgRating.toFixed(1)} / 5)`,
      detail: `${best.satisfiedPct.toFixed(0)}% of ${best.responses} applicants rated the visit 4–5 stars ${periodLabel}.`,
      action: 'Ask this branch to share its counter practices with lower-rated branches.',
    });
  }

  const order: Record<FindingSeverity, number> = { critical: 0, warning: 1, info: 2, good: 3 };
  return findings.sort((a, b) => order[a.severity] - order[b.severity]);
}
