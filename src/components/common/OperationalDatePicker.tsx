import { CalendarDays, ChevronLeft, ChevronRight } from 'lucide-react';
import { addDaysToDateString, isValidDateString } from '../../lib/operationalDate';

interface OperationalDatePickerProps {
  /** Selected Asia/Karachi date (YYYY-MM-DD). */
  value: string;
  /** Current Asia/Karachi date; future dates are not selectable. */
  today: string;
  /** Pass null to return to the live "today" view. */
  onChange: (date: string | null) => void;
  disabled?: boolean;
  id?: string;
}

/**
 * Compact Asia/Karachi operational date selector: previous day, date input,
 * next day and a "Today" shortcut that returns to the live view.
 */
export function OperationalDatePicker({ value, today, onChange, disabled, id = 'operational-date' }: OperationalDatePickerProps) {
  const isToday = value === today;

  return (
    <div className="operational-date-picker" role="group" aria-label="Operational date (PKT)">
      <button
        type="button"
        className="icon-button"
        onClick={() => onChange(addDaysToDateString(value, -1))}
        disabled={disabled}
        title="Previous day"
        aria-label="Previous day"
      >
        <ChevronLeft size={14} />
      </button>
      <label className="operational-date-input" htmlFor={id}>
        <CalendarDays size={14} aria-hidden="true" />
        <input
          id={id}
          type="date"
          value={value}
          max={today}
          disabled={disabled}
          onChange={(e) => {
            const next = e.target.value;
            if (!next) {
              onChange(null);
              return;
            }
            if (isValidDateString(next)) onChange(next > today ? null : next);
          }}
          aria-label="Select operational date (Asia/Karachi)"
        />
      </label>
      <button
        type="button"
        className="icon-button"
        onClick={() => onChange(addDaysToDateString(value, 1))}
        disabled={disabled || isToday}
        title="Next day"
        aria-label="Next day"
      >
        <ChevronRight size={14} />
      </button>
      <button
        type="button"
        className={`btn btn-sm ${isToday ? 'btn-primary' : 'btn-secondary'}`}
        onClick={() => onChange(null)}
        disabled={disabled || isToday}
        title="Return to today's live data"
      >
        Today
      </button>
    </div>
  );
}
