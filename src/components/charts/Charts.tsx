import { useLayoutEffect, useMemo, useRef, useState } from 'react';

/**
 * Lightweight SVG charts for the portal (no chart library).
 * Colours come from CSS custom properties (--series-*, --status-*) so the
 * light and dark themes each use their own validated steps.
 */

export interface ChartSeries {
  key: string;
  name: string;
  color: string;
  values: number[];
}

type ValueFormat = (value: number) => string;

const defaultFormat: ValueFormat = (v) => v.toLocaleString('en-US');

function useElementWidth<T extends HTMLElement>(fallback = 600) {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(fallback);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setWidth(el.clientWidth || fallback);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const next = Math.round(entries[0].contentRect.width);
      if (next > 0) setWidth(next);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [fallback]);
  return { ref, width };
}

/** Rounds the axis maximum up to a clean value and returns evenly spaced ticks. */
function niceScale(max: number, tickCount = 4): { max: number; ticks: number[] } {
  if (!Number.isFinite(max) || max <= 0) return { max: tickCount, ticks: Array.from({ length: tickCount + 1 }, (_, i) => i) };
  const rough = max / tickCount;
  const magnitude = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * magnitude).find((s) => s >= rough) ?? rough;
  const niceStep = step < 1 ? 1 : step;
  const niceMax = Math.ceil(max / niceStep) * niceStep;
  const ticks: number[] = [];
  for (let v = 0; v <= niceMax + 1e-9; v += niceStep) ticks.push(Math.round(v * 100) / 100);
  return { max: niceMax, ticks };
}

function compactTick(v: number): string {
  if (Math.abs(v) >= 10000) return `${Math.round(v / 1000)}K`;
  return v.toLocaleString('en-US');
}

export function ChartLegend({ items }: { items: Array<{ name: string; color: string; dashed?: boolean }> }) {
  return (
    <div className="viz-legend" role="list">
      {items.map((item) => (
        <span className="viz-legend-item" role="listitem" key={item.name}>
          <span
            className={`viz-legend-key ${item.dashed ? 'dashed' : ''}`}
            style={item.dashed ? { borderColor: item.color } : { background: item.color }}
            aria-hidden="true"
          />
          {item.name}
        </span>
      ))}
    </div>
  );
}

interface TooltipState {
  x: number;
  y: number;
  title: string;
  rows: Array<{ name: string; value: string; color?: string }>;
}

function ChartTooltip({ state, containerWidth }: { state: TooltipState | null; containerWidth: number }) {
  if (!state) return null;
  const flip = state.x > containerWidth * 0.62;
  return (
    <div
      className="viz-tooltip"
      style={{
        left: flip ? undefined : state.x + 14,
        right: flip ? containerWidth - state.x + 14 : undefined,
        top: Math.max(4, state.y - 12),
      }}
      role="status"
    >
      <div className="viz-tooltip-title">{state.title}</div>
      {state.rows.map((row) => (
        <div className="viz-tooltip-row" key={row.name}>
          {row.color && <span className="viz-tooltip-key" style={{ background: row.color }} />}
          <span className="viz-tooltip-name">{row.name}</span>
          <strong>{row.value}</strong>
        </div>
      ))}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Line chart (time series) with crosshair tooltip                            */
/* -------------------------------------------------------------------------- */

interface LineChartProps {
  labels: string[];
  /** Optional longer labels for the tooltip (e.g. full dates). */
  tooltipLabels?: string[];
  series: ChartSeries[];
  height?: number;
  valueFormat?: ValueFormat;
  /** Area wash under the first series. */
  area?: boolean;
  reference?: { value: number; label: string };
  ariaLabel: string;
}

export function LineChart({
  labels,
  tooltipLabels,
  series,
  height = 240,
  valueFormat = defaultFormat,
  area = true,
  reference,
  ariaLabel,
}: LineChartProps) {
  const { ref, width } = useElementWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);

  const padLeft = 40;
  const padRight = 16;
  const padTop = 14;
  const padBottom = 28;
  const plotW = Math.max(40, width - padLeft - padRight);
  const plotH = height - padTop - padBottom;
  const n = labels.length;

  const dataMax = Math.max(0, ...series.flatMap((s) => s.values), reference?.value ?? 0);
  const { max: yMax, ticks } = niceScale(dataMax);
  const xAt = (i: number) => (n <= 1 ? padLeft + plotW / 2 : padLeft + (i / (n - 1)) * plotW);
  const yAt = (v: number) => padTop + plotH - (v / yMax) * plotH;

  const labelEvery = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(plotW / 64))));

  function onMove(event: React.MouseEvent<SVGRectElement>) {
    if (n === 0) return;
    const rect = (event.currentTarget.ownerSVGElement as SVGSVGElement).getBoundingClientRect();
    const x = event.clientX - rect.left;
    const idx = n <= 1 ? 0 : Math.round(((x - padLeft) / plotW) * (n - 1));
    setHover(Math.min(n - 1, Math.max(0, idx)));
  }

  const tooltip: TooltipState | null =
    hover === null
      ? null
      : {
          x: xAt(hover),
          y: Math.min(...series.map((s) => yAt(s.values[hover] ?? 0))),
          title: tooltipLabels?.[hover] ?? labels[hover],
          rows: series.map((s) => ({ name: s.name, value: valueFormat(s.values[hover] ?? 0), color: s.color })),
        };

  return (
    <div className="viz-root" ref={ref}>
      <svg width={width} height={height} role="img" aria-label={ariaLabel} className="viz-svg">
        {ticks.map((t) => (
          <g key={t}>
            <line x1={padLeft} x2={padLeft + plotW} y1={yAt(t)} y2={yAt(t)} className={t === 0 ? 'viz-baseline' : 'viz-grid'} />
            <text x={padLeft - 8} y={yAt(t) + 3.5} textAnchor="end" className="viz-tick">
              {compactTick(t)}
            </text>
          </g>
        ))}

        {labels.map((label, i) =>
          (n - 1 - i) % labelEvery === 0 ? (
            <text key={`${label}-${i}`} x={xAt(i)} y={height - 8} textAnchor="middle" className="viz-tick">
              {label}
            </text>
          ) : null,
        )}

        {area && series[0] && n > 1 && (
          <path
            d={`M ${xAt(0)} ${yAt(0)} ${series[0].values.map((v, i) => `L ${xAt(i)} ${yAt(v)}`).join(' ')} L ${xAt(n - 1)} ${yAt(0)} Z`}
            style={{ fill: series[0].color }}
            className="viz-area"
          />
        )}

        {reference && reference.value <= yMax && (
          <g>
            <line x1={padLeft} x2={padLeft + plotW} y1={yAt(reference.value)} y2={yAt(reference.value)} className="viz-reference" />
            <text x={padLeft + 6} y={yAt(reference.value) - 5} textAnchor="start" className="viz-reference-label">
              {reference.label}
            </text>
          </g>
        )}

        {series.map((s) => (
          <g key={s.key}>
            {n > 1 && (
              <polyline
                points={s.values.map((v, i) => `${xAt(i)},${yAt(v)}`).join(' ')}
                fill="none"
                style={{ stroke: s.color }}
                className="viz-line"
              />
            )}
            {n > 0 && (
              <circle
                cx={xAt(n - 1)}
                cy={yAt(s.values[n - 1] ?? 0)}
                r={4}
                style={{ fill: s.color }}
                className="viz-dot"
              />
            )}
          </g>
        ))}

        {hover !== null && (
          <g pointerEvents="none">
            <line x1={xAt(hover)} x2={xAt(hover)} y1={padTop} y2={padTop + plotH} className="viz-crosshair" />
            {series.map((s) => (
              <circle key={s.key} cx={xAt(hover)} cy={yAt(s.values[hover] ?? 0)} r={4.5} style={{ fill: s.color }} className="viz-dot" />
            ))}
          </g>
        )}

        <rect
          x={padLeft}
          y={padTop}
          width={plotW}
          height={plotH}
          fill="transparent"
          onMouseMove={onMove}
          onMouseLeave={() => setHover(null)}
        />
      </svg>
      <ChartTooltip state={tooltip} containerWidth={width} />
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Grouped column chart (categories × series)                                 */
/* -------------------------------------------------------------------------- */

interface ColumnChartProps {
  categories: string[];
  series: ChartSeries[];
  height?: number;
  valueFormat?: ValueFormat;
  ariaLabel: string;
  onSelectCategory?: (index: number) => void;
}

export function ColumnChart({
  categories,
  series,
  height = 250,
  valueFormat = defaultFormat,
  ariaLabel,
  onSelectCategory,
}: ColumnChartProps) {
  const { ref, width } = useElementWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);

  const padLeft = 40;
  const padRight = 12;
  const padTop = 18;
  const padBottom = 34;
  const plotW = Math.max(40, width - padLeft - padRight);
  const plotH = height - padTop - padBottom;
  const n = Math.max(1, categories.length);
  const band = plotW / n;
  const gap = 2;
  const barW = Math.max(4, Math.min(24, (band * 0.72 - gap * (series.length - 1)) / Math.max(1, series.length)));
  const groupW = barW * series.length + gap * (series.length - 1);

  const dataMax = Math.max(0, ...series.flatMap((s) => s.values));
  const { max: yMax, ticks } = niceScale(dataMax);
  const yAt = (v: number) => padTop + plotH - (v / yMax) * plotH;
  const maxLabelChars = Math.max(4, Math.floor(band / 6.5));

  function barPath(x: number, v: number) {
    const top = yAt(v);
    const base = yAt(0);
    const h = base - top;
    if (h <= 0) return '';
    const r = Math.min(4, h, barW / 2);
    return `M ${x} ${base} L ${x} ${top + r} Q ${x} ${top} ${x + r} ${top} L ${x + barW - r} ${top} Q ${x + barW} ${top} ${x + barW} ${top + r} L ${x + barW} ${base} Z`;
  }

  const tooltip: TooltipState | null =
    hover === null
      ? null
      : {
          x: padLeft + band * hover + band / 2,
          y: Math.min(...series.map((s) => yAt(s.values[hover] ?? 0))),
          title: categories[hover],
          rows: series.map((s) => ({ name: s.name, value: valueFormat(s.values[hover] ?? 0), color: s.color })),
        };

  return (
    <div className="viz-root" ref={ref}>
      <svg width={width} height={height} role="img" aria-label={ariaLabel} className="viz-svg">
        {ticks.map((t) => (
          <g key={t}>
            <line x1={padLeft} x2={padLeft + plotW} y1={yAt(t)} y2={yAt(t)} className={t === 0 ? 'viz-baseline' : 'viz-grid'} />
            <text x={padLeft - 8} y={yAt(t) + 3.5} textAnchor="end" className="viz-tick">
              {compactTick(t)}
            </text>
          </g>
        ))}

        {categories.map((cat, ci) => {
          const groupX = padLeft + band * ci + (band - groupW) / 2;
          const label = cat.length > maxLabelChars ? `${cat.slice(0, maxLabelChars - 1)}…` : cat;
          return (
            <g key={`${cat}-${ci}`}>
              {hover === ci && (
                <rect x={padLeft + band * ci + 2} y={padTop} width={band - 4} height={plotH} className="viz-hover-band" />
              )}
              {series.map((s, si) => (
                <path key={s.key} d={barPath(groupX + si * (barW + gap), s.values[ci] ?? 0)} style={{ fill: s.color }} />
              ))}
              <text x={padLeft + band * ci + band / 2} y={height - 12} textAnchor="middle" className="viz-tick viz-category">
                {label}
              </text>
              <rect
                x={padLeft + band * ci}
                y={padTop}
                width={band}
                height={plotH + padBottom}
                fill="transparent"
                style={{ cursor: onSelectCategory ? 'pointer' : 'default' }}
                onMouseEnter={() => setHover(ci)}
                onMouseLeave={() => setHover(null)}
                onClick={() => onSelectCategory?.(ci)}
              />
            </g>
          );
        })}
      </svg>
      <ChartTooltip state={tooltip} containerWidth={width} />
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Horizontal ranked bars (HTML, so labels never scale)                       */
/* -------------------------------------------------------------------------- */

export interface BarRow {
  key: string;
  label: string;
  sublabel?: string;
  value: number;
  color?: string;
  /** Tooltip / title text. */
  hint?: string;
}

interface BarListProps {
  rows: BarRow[];
  valueFormat?: ValueFormat;
  max?: number;
  reference?: { value: number; label: string };
  color?: string;
  emptyText?: string;
  onSelect?: (key: string) => void;
}

export function BarList({ rows, valueFormat = defaultFormat, max, reference, color = 'var(--series-1)', emptyText = 'No data', onSelect }: BarListProps) {
  const scaleMax = Math.max(1, max ?? 0, ...rows.map((r) => r.value), reference ? reference.value * 1.15 : 0);
  if (rows.length === 0) return <p className="viz-empty">{emptyText}</p>;
  return (
    <div className="viz-barlist">
      {rows.map((row) => {
        const pct = Math.max(0, Math.min(100, (row.value / scaleMax) * 100));
        const Tag = onSelect ? 'button' : 'div';
        return (
          <Tag
            key={row.key}
            className={`viz-bar-row ${onSelect ? 'is-clickable' : ''}`}
            title={row.hint ?? `${row.label}: ${valueFormat(row.value)}`}
            {...(onSelect ? { type: 'button' as const, onClick: () => onSelect(row.key) } : {})}
          >
            <span className="viz-bar-label">
              <span className="viz-bar-name">{row.label}</span>
              {row.sublabel && <span className="viz-bar-sub">{row.sublabel}</span>}
            </span>
            <span className="viz-bar-track">
              <span className="viz-bar-fill" style={{ width: `${pct}%`, background: row.color ?? color }} />
              {reference && (
                <span
                  className="viz-bar-reference"
                  style={{ left: `${Math.min(100, (reference.value / scaleMax) * 100)}%` }}
                  aria-hidden="true"
                />
              )}
            </span>
            <span className="viz-bar-value">{valueFormat(row.value)}</span>
          </Tag>
        );
      })}
      {reference && (
        <div className="viz-bar-reference-note">
          <span className="viz-legend-key dashed" aria-hidden="true" /> {reference.label}
        </div>
      )}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Donut (part-to-whole, ≤ 5 segments) with legend table                      */
/* -------------------------------------------------------------------------- */

export interface DonutSegment {
  key: string;
  label: string;
  value: number;
  color: string;
}

interface DonutChartProps {
  segments: DonutSegment[];
  centerValue: string;
  centerLabel: string;
  size?: number;
  valueFormat?: ValueFormat;
  ariaLabel: string;
}

export function DonutChart({ segments, centerValue, centerLabel, size = 148, valueFormat = defaultFormat, ariaLabel }: DonutChartProps) {
  const [hover, setHover] = useState<string | null>(null);
  const total = segments.reduce((sum, s) => sum + s.value, 0);
  const stroke = 16;
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const gapLen = segments.filter((s) => s.value > 0).length > 1 ? 2 : 0;

  const arcs = useMemo(() => {
    let offset = 0;
    return segments.map((s) => {
      const len = total > 0 ? (s.value / total) * c : 0;
      const arc = { ...s, dash: Math.max(0, len - gapLen), offset };
      offset += len;
      return arc;
    });
  }, [segments, total, c, gapLen]);

  const active = hover ? segments.find((s) => s.key === hover) : null;

  return (
    <div className="viz-donut">
      <div className="viz-donut-figure" style={{ width: size, height: size }}>
        <svg width={size} height={size} role="img" aria-label={ariaLabel}>
          <circle cx={size / 2} cy={size / 2} r={r} className="viz-donut-track" strokeWidth={stroke} fill="none" />
          {total > 0 &&
            arcs.map((a) =>
              a.dash > 0 ? (
                <circle
                  key={a.key}
                  cx={size / 2}
                  cy={size / 2}
                  r={r}
                  fill="none"
                  strokeWidth={hover === a.key ? stroke + 3 : stroke}
                  style={{ stroke: a.color, opacity: hover && hover !== a.key ? 0.45 : 1 }}
                  strokeDasharray={`${a.dash} ${c - a.dash}`}
                  strokeDashoffset={-a.offset}
                  transform={`rotate(-90 ${size / 2} ${size / 2})`}
                  onMouseEnter={() => setHover(a.key)}
                  onMouseLeave={() => setHover(null)}
                >
                  <title>{`${a.label}: ${valueFormat(a.value)}`}</title>
                </circle>
              ) : null,
            )}
        </svg>
        <div className="viz-donut-center">
          <strong>{active ? valueFormat(active.value) : centerValue}</strong>
          <span>{active ? active.label : centerLabel}</span>
        </div>
      </div>
      <table className="viz-donut-legend">
        <tbody>
          {segments.map((s) => (
            <tr
              key={s.key}
              onMouseEnter={() => setHover(s.key)}
              onMouseLeave={() => setHover(null)}
              className={hover === s.key ? 'is-active' : ''}
            >
              <td>
                <span className="viz-legend-key" style={{ background: s.color }} aria-hidden="true" />
                {s.label}
              </td>
              <td className="num">{valueFormat(s.value)}</td>
              <td className="num muted">{total > 0 ? `${Math.round((s.value / total) * 100)}%` : '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Sparkline for stat cards                                                    */
/* -------------------------------------------------------------------------- */

export function Sparkline({ values, color = 'var(--series-1)', height = 30 }: { values: number[]; color?: string; height?: number }) {
  const { ref, width } = useElementWidth<HTMLDivElement>(120);
  if (values.length < 2) return <div ref={ref} style={{ height }} />;
  const max = Math.max(1, ...values);
  const step = width / (values.length - 1);
  const pts = values.map((v, i) => `${i * step},${height - 3 - (v / max) * (height - 6)}`);
  return (
    <div ref={ref} className="viz-sparkline" aria-hidden="true">
      <svg width={width} height={height}>
        <polyline points={pts.join(' ')} fill="none" style={{ stroke: color }} strokeWidth={1.75} strokeLinejoin="round" strokeLinecap="round" />
      </svg>
    </div>
  );
}

/** Proportional segmented bar (e.g. outcome split), with a 2px surface gap. */
export function StackedBar({ segments, height = 10 }: { segments: DonutSegment[]; height?: number }) {
  const total = segments.reduce((s, x) => s + x.value, 0);
  return (
    <div className="viz-stack" style={{ height }}>
      {total > 0 ? (
        segments
          .filter((s) => s.value > 0)
          .map((s) => (
            <span key={s.key} style={{ flexGrow: s.value, background: s.color }} title={`${s.label}: ${s.value}`} />
          ))
      ) : (
        <span className="viz-stack-empty" />
      )}
    </div>
  );
}
