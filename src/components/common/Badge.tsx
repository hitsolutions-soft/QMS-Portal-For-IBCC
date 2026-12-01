import type { ReactNode } from 'react';

export type BadgeVariant = 'green' | 'blue' | 'amber' | 'red' | 'gray' | 'violet' | 'teal';

interface BadgeProps {
  variant?: BadgeVariant;
  children: ReactNode;
  className?: string;
  dot?: boolean;
  size?: 'sm' | 'md';
}

export function Badge({
  variant = 'blue',
  children,
  className = '',
  dot = false,
  size = 'md',
}: BadgeProps) {
  // Light-theme refined enterprise badge color schemes with high contrast text
  const variantStyles: Record<BadgeVariant, { color: string; bg: string; border: string; dot: string }> = {
    green: {
      color: '#047857', // emerald-700
      bg: '#ecfdf5',    // emerald-50
      border: '#a7f3d0', // emerald-200
      dot: '#10b981',   // emerald-500
    },
    blue: {
      color: '#0369a1', // sky-700
      bg: '#f0f9ff',    // sky-50
      border: '#bae6fd', // sky-200
      dot: '#0284c7',   // sky-600
    },
    amber: {
      color: '#b45309', // amber-700
      bg: '#fffbeb',    // amber-50
      border: '#fde68a', // amber-200
      dot: '#f59e0b',   // amber-500
    },
    red: {
      color: '#b91c1c', // red-700
      bg: '#fef2f2',    // red-50
      border: '#fecaca', // red-200
      dot: '#ef4444',   // red-500
    },
    gray: {
      color: '#475569', // slate-600
      bg: '#f1f5f9',    // slate-100
      border: '#cbd5e1', // slate-300
      dot: '#64748b',   // slate-500
    },
    violet: {
      color: '#6d28d9', // violet-700
      bg: '#f5f3ff',    // violet-50
      border: '#ddd6fe', // violet-200
      dot: '#8b5cf6',   // violet-500
    },
    teal: {
      color: '#0f766e', // teal-700
      bg: '#f0fdfa',    // teal-50
      border: '#99f6e4', // teal-200
      dot: '#14b8a6',   // teal-500
    },
  };

  const style = variantStyles[variant] || variantStyles.blue;
  const padding = size === 'sm' ? '2px 6px' : '3px 8px';
  const fontSize = size === 'sm' ? '9px' : '10px';

  return (
    <span
      className={`custom-badge ${className}`}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: '5px',
        padding,
        borderRadius: '6px',
        fontSize,
        fontWeight: 600,
        fontFamily: 'var(--mono)',
        textTransform: 'uppercase',
        letterSpacing: '0.4px',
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
      {children}
    </span>
  );
}
