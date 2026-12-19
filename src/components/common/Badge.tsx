import type { ReactNode } from 'react';

export type BadgeVariant = 'green' | 'blue' | 'amber' | 'red' | 'gray' | 'violet' | 'teal';

interface BadgeProps {
  variant?: BadgeVariant;
  children: ReactNode;
  className?: string;
  dot?: boolean;
  size?: 'sm' | 'md';
}

const ACRONYMS = new Set(['QR', 'MFA', 'RLS', 'PKT', 'API', 'HO', 'IP', 'SLA', 'CSV', 'PDF', 'JSON', 'UTC', 'ID', 'N/A', 'OK']);

/** Render all-caps status words in title case ("ONLINE" → "Online"); codes and acronyms are kept. */
function softenCaps(text: string): string {
  if (text !== text.toUpperCase() || !/[A-Z]{2}/.test(text)) return text;
  return text.replace(/[A-Z][A-Z/]*/g, (word) =>
    ACRONYMS.has(word) ? word : word.charAt(0) + word.slice(1).toLowerCase(),
  );
}

export function Badge({
  variant = 'blue',
  children,
  className = '',
  dot = false,
  size = 'md',
}: BadgeProps) {
  // Theme-aware badge colours: the CSS custom properties switch with <html data-theme>.
  const variantStyles: Record<BadgeVariant, { color: string; bg: string; border: string; dot: string }> = {
    green: { color: 'var(--green-text)', bg: 'var(--green-bg)', border: 'var(--green-border)', dot: 'var(--green-dot)' },
    blue: { color: 'var(--accent-hover)', bg: 'var(--accent-soft)', border: 'var(--accent-border)', dot: 'var(--accent-primary)' },
    amber: { color: 'var(--amber-text)', bg: 'var(--amber-bg)', border: 'var(--amber-border)', dot: 'var(--amber-dot)' },
    red: { color: 'var(--red-text)', bg: 'var(--red-bg)', border: 'var(--red-border)', dot: 'var(--red-dot)' },
    gray: { color: 'var(--text-slate)', bg: 'var(--bg-subtle)', border: 'var(--border-medium)', dot: 'var(--text-muted)' },
    violet: { color: 'var(--violet-text)', bg: 'var(--violet-bg)', border: 'var(--violet-border)', dot: '#8b5cf6' },
    teal: { color: 'var(--teal-primary)', bg: 'var(--teal-light)', border: 'var(--teal-border)', dot: '#14b8a6' },
  };

  const style = variantStyles[variant] || variantStyles.blue;
  const padding = size === 'sm' ? '1px 7px' : '2px 8px';
  const fontSize = size === 'sm' ? '11px' : '11.5px';

  return (
    <span
      className={`custom-badge ${className}`}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: '5px',
        padding,
        borderRadius: '999px',
        fontSize,
        fontWeight: 600,
        letterSpacing: '0.1px',
        color: style.color,
        background: style.bg,
        border: `1px solid ${style.border}`,
        whiteSpace: 'nowrap',
        lineHeight: 1.4,
      }}
    >
      {dot && (
        <span
          style={{
            width: '6px',
            height: '6px',
            borderRadius: '50%',
            backgroundColor: style.dot,
            flexShrink: 0,
          }}
        />
      )}
      {typeof children === 'string' ? softenCaps(children) : children}
    </span>
  );
}
