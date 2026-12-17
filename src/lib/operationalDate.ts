import { useEffect, useState } from 'react';

/**
 * Operational calendar helpers. All QMS daily figures are keyed by the
 * Asia/Karachi calendar date (PKT, UTC+5, no DST), matching how the database
 * keys `branch_daily_summaries.summary_date`.
 */
export const OPERATIONAL_TIMEZONE = 'Asia/Karachi';
const KARACHI_UTC_OFFSET = '+05:00';

/** YYYY-MM-DD for the given instant in Asia/Karachi. */
export function getKarachiDateString(date: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: OPERATIONAL_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

/** Adds (or subtracts) whole days to a YYYY-MM-DD string. */
export function addDaysToDateString(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** Karachi date N days before today. */
export function getKarachiDateOffsetString(daysAgo: number, from: string = getKarachiDateString()): string {
  return addDaysToDateString(from, -daysAgo);
}

/** ISO instants bounding a Karachi calendar day: [start, end). */
export function getKarachiDayBounds(dateStr: string): { start: string; end: string } {
  const start = new Date(`${dateStr}T00:00:00${KARACHI_UTC_OFFSET}`);
  const end = new Date(`${addDaysToDateString(dateStr, 1)}T00:00:00${KARACHI_UTC_OFFSET}`);
  return { start: start.toISOString(), end: end.toISOString() };
}

/** Human label for a YYYY-MM-DD operational date, e.g. "Dec 16, 2026". */
export function formatOperationalDateLabel(dateStr: string): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(new Date(Date.UTC(y, m - 1, d)));
}

export function isValidDateString(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** Milliseconds until the next Asia/Karachi midnight. */
export function msUntilNextKarachiMidnight(now: Date = new Date()): number {
  const today = getKarachiDateString(now);
  const next = new Date(`${addDaysToDateString(today, 1)}T00:00:00${KARACHI_UTC_OFFSET}`);
  return Math.max(0, next.getTime() - now.getTime());
}

/**
 * Current Asia/Karachi date that rolls over automatically at Karachi midnight
 * (and re-checks every minute to survive sleep/clock changes).
 */
export function useKarachiToday(): string {
  const [today, setToday] = useState(() => getKarachiDateString());

  useEffect(() => {
    let midnightTimer: ReturnType<typeof setTimeout> | undefined;

    const sync = () => {
      setToday((prev) => {
        const next = getKarachiDateString();
        return prev === next ? prev : next;
      });
    };

    const scheduleMidnight = () => {
      midnightTimer = setTimeout(() => {
        sync();
        scheduleMidnight();
      }, msUntilNextKarachiMidnight() + 1000);
    };

    scheduleMidnight();
    const minuteTimer = setInterval(sync, 60_000);
    const onVisible = () => {
      if (document.visibilityState === 'visible') sync();
    };
    document.addEventListener('visibilitychange', onVisible);

    return () => {
      if (midnightTimer) clearTimeout(midnightTimer);
      clearInterval(minuteTimer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  return today;
}

/**
 * Selected operational date for a dashboard. `null` means "follow today" so the
 * view rolls over at midnight; a concrete date pins a historical day.
 */
export function useOperationalDate(): {
  today: string;
  selectedDate: string;
  isToday: boolean;
  setSelectedDate: (date: string | null) => void;
} {
  const today = useKarachiToday();
  const [pinned, setPinned] = useState<string | null>(null);

  const setSelectedDate = (date: string | null) => {
    if (!date || !isValidDateString(date) || date >= today) {
      setPinned(null);
      return;
    }
    setPinned(date);
  };

  const selectedDate = pinned && pinned < today ? pinned : today;
  return { today, selectedDate, isToday: selectedDate === today, setSelectedDate };
}
