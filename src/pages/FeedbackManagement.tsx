import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Download,
  MessageSquareText,
  RefreshCw,
  Smile,
  Star,
  ThumbsDown,
  ThumbsUp,
} from 'lucide-react';
import type { FeedbackRecord, FeedbackSummaryPayload, PortalAccess } from '../lib/types';
import { loadFeedbackList, loadFeedbackSummary, logReportExport } from '../lib/data';
import { addDaysToDateString, getKarachiDateString } from '../lib/operationalDate';
import {
  buildFeedbackFindings,
  FEEDBACK_TOPIC_LABELS,
  type BranchFeedbackRow,
} from '../lib/insights';
import { PageHeader } from '../components/common/PageHeader';
import { StatCard } from '../components/common/StatCard';
import { EmptyState } from '../components/common/EmptyState';
import { SearchInput } from '../components/common/SearchInput';
import { FindingsList } from '../components/common/FindingsList';
import { Modal } from '../components/common/Modal';
import { BarList, LineChart } from '../components/charts/Charts';

interface FeedbackManagementProps {
  access: PortalAccess;
  hasGlobalAccess: boolean;
  selectedBranchId: string | null;
  onChangeSelectedBranch: (branchId: string | null) => void;
}

type Period = '7d' | '30d' | '90d';
type RatingFilter = 'all' | 'poor' | '3' | '4' | '5' | 'complaints';
type SourceFilter = 'all' | 'public' | 'branch';

const PERIOD_DAYS: Record<Period, number> = { '7d': 7, '30d': 30, '90d': 90 };
const PERIOD_LABEL: Record<Period, string> = { '7d': 'in the last 7 days', '30d': 'in the last 30 days', '90d': 'in the last 90 days' };
const PAGE_SIZE = 200;
const PUBLIC_CHANNELS = new Set(['public_web', 'mobile_qr', 'web_portal', 'mobile_web']);

const RATING_WORDS: Record<number, string> = { 5: 'Very good', 4: 'Good', 3: 'Average', 2: 'Poor', 1: 'Very poor' };
const RATING_COLORS: Record<number, string> = {
  5: 'var(--status-good)',
  4: 'var(--series-3)',
  3: 'var(--viz-neutral)',
  2: 'var(--status-serious)',
  1: 'var(--status-critical)',
};

function channelLabel(channel: string): string {
  if (PUBLIC_CHANNELS.has(channel)) return 'Public portal';
  if (channel.includes('kiosk') || channel === 'dispenser') return 'Branch kiosk';
  if (channel === 'counter_tablet') return 'Counter tablet';
  if (channel === 'branch_desk') return 'Branch desk';
  return channel.replace(/_/g, ' ');
}

function formatWhen(iso: string): string {
  try {
    return new Date(iso).toLocaleString('en-US', {
      timeZone: 'Asia/Karachi', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

function shortDate(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' });
}

function Stars({ rating }: { rating: number | null }) {
  if (rating === null) return <span className="muted-dash">Not rated</span>;
  return (
    <span className="fb-stars" aria-label={`${rating} of 5 stars`} title={`${rating} of 5 — ${RATING_WORDS[rating]}`}>
      {[1, 2, 3, 4, 5].map((s) => (
        <Star key={s} size={13} className={s <= rating ? 'on' : ''} aria-hidden="true" />
      ))}
    </span>
  );
}

function tone(record: FeedbackRecord): 'bad' | 'good' | '' {
  if (record.is_complaint || (record.rating !== null && record.rating <= 2)) return 'bad';
  if (record.rating === 5) return 'good';
  return '';
}

export function FeedbackManagement({ access, hasGlobalAccess, selectedBranchId, onChangeSelectedBranch }: FeedbackManagementProps) {
  const [period, setPeriod] = useState<Period>('30d');
  const [ratingFilter, setRatingFilter] = useState<RatingFilter>('all');
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all');
  const [search, setSearch] = useState('');
  const [summary, setSummary] = useState<FeedbackSummaryPayload | null>(null);
  const [records, setRecords] = useState<FeedbackRecord[]>([]);
  const [totalRecords, setTotalRecords] = useState(0);
  const [branchRows, setBranchRows] = useState<BranchFeedbackRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<FeedbackRecord | null>(null);

  const selectedBranch = selectedBranchId ? access.branches.find((b) => b.id === selectedBranchId) ?? null : null;
  const branchScope = selectedBranch ? [selectedBranch] : access.branches.filter((b) => b.status !== 'inactive');

  const range = useMemo(() => {
    const end = getKarachiDateString();
    return { start: addDaysToDateString(end, -(PERIOD_DAYS[period] - 1)), end };
  }, [period]);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    const branchId = selectedBranchId ?? undefined;
    try {
      const [sum, list, perBranch] = await Promise.all([
        loadFeedbackSummary({ branchId, startDate: range.start, endDate: range.end }),
        loadFeedbackList({ branchId, startDate: range.start, endDate: range.end, limit: PAGE_SIZE, offset: 0 }),
        Promise.all(
          branchScope.map(async (b) => {
            const s = await loadFeedbackSummary({ branchId: b.id, startDate: range.start, endDate: range.end });
            return {
              branchId: b.id,
              branchName: b.name,
              responses: s.total_responses,
              avgRating: s.avg_rating,
              satisfiedPct: s.csat_score,
              poor: s.rating_breakdown.stars_1 + s.rating_breakdown.stars_2,
            } satisfies BranchFeedbackRow;
          }),
        ),
      ]);
      setSummary(sum);
      setRecords(list);
      setTotalRecords(list[0]?.total_records ?? list.length);
      setBranchRows(perBranch);
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'Feedback could not be loaded.');
    } finally {
      setLoading(false);
    }
    // branchScope is derived from access + selection, both already in the dependencies.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedBranchId, range, access.branches]);

  useEffect(() => {
    void load();
  }, [load]);

  async function loadMore() {
    setLoadingMore(true);
    try {
      const next = await loadFeedbackList({
        branchId: selectedBranchId ?? undefined, startDate: range.start, endDate: range.end, limit: PAGE_SIZE, offset: records.length,
      });
      setRecords((prev) => [...prev, ...next]);
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'More feedback could not be loaded.');
    } finally {
      setLoadingMore(false);
    }
  }

  // ---- derived figures -----------------------------------------------------
  const days = useMemo(() => {
    const byDate = new Map((summary?.daily_trends ?? []).map((d) => [d.date, d]));
    return Array.from({ length: PERIOD_DAYS[period] }, (_, i) => {
      const date = addDaysToDateString(range.start, i);
      const d = byDate.get(date);
      return { date, total: d?.total ?? 0, avg: d?.avg_rating ?? 0 };
    });
  }, [summary, period, range.start]);
  const ratedDays = days.filter((d) => d.total > 0);

  const total = summary?.total_responses ?? 0;
  const breakdown = summary?.rating_breakdown ?? { stars_5: 0, stars_4: 0, stars_3: 0, stars_2: 0, stars_1: 0 };
  const poorCount = breakdown.stars_1 + breakdown.stars_2;
  // Percentages use responses that gave a star rating, not all responses.
  const ratedCount = breakdown.stars_5 + breakdown.stars_4 + breakdown.stars_3 + breakdown.stars_2 + breakdown.stars_1;
  const ratingShare = (item: { count: number }) => {
    const pct = ratedCount > 0 ? Math.round((item.count / ratedCount) * 100) : 0;
    return pct;
  };
  const complaints = records.filter((r) => r.is_complaint).length;
  const publicShare = records.length ? Math.round((records.filter((r) => PUBLIC_CHANNELS.has(r.channel)).length / records.length) * 100) : 0;

  const topics = useMemo(() => {
    const all = new Map<string, number>();
    const poor = new Map<string, number>();
    for (const r of records) {
      for (const c of r.categories) {
        all.set(c, (all.get(c) ?? 0) + 1);
        if (r.rating !== null && r.rating <= 2) poor.set(c, (poor.get(c) ?? 0) + 1);
      }
    }
    return [...all.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([key, value]) => ({
        key,
        label: FEEDBACK_TOPIC_LABELS[key] ?? key.replace(/_/g, ' '),
        sublabel: poor.get(key) ? `${poor.get(key)} in poor ratings` : undefined,
        value,
      }));
  }, [records]);

  const findings = useMemo(
    () => buildFeedbackFindings(branchRows, records, PERIOD_LABEL[period]),
    [branchRows, records, period],
  );

  const attention = records.filter((r) => tone(r) === 'bad').slice(0, 5);
  const praise = records.filter((r) => r.rating === 5).sort((a, b) => Number(Boolean(b.comments)) - Number(Boolean(a.comments))).slice(0, 5);

  const comparison = useMemo(() => [...branchRows].sort((a, b) => b.avgRating - a.avgRating || b.responses - a.responses), [branchRows]);
  const rated = comparison.filter((r) => r.responses > 0);
  const bestAvg = rated.length > 1 ? Math.max(...rated.map((r) => r.avgRating)) : null;
  const worstAvg = rated.length > 1 ? Math.min(...rated.map((r) => r.avgRating)) : null;

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return records.filter((r) => {
      if (sourceFilter === 'public' && !PUBLIC_CHANNELS.has(r.channel)) return false;
      if (sourceFilter === 'branch' && PUBLIC_CHANNELS.has(r.channel)) return false;
      if (ratingFilter === 'poor' && !(r.rating !== null && r.rating <= 2)) return false;
      if (ratingFilter === 'complaints' && !r.is_complaint) return false;
      if (['3', '4', '5'].includes(ratingFilter) && r.rating !== Number(ratingFilter)) return false;
      if (!q) return true;
      return [r.comments, r.ticket_number, r.branch_name, r.department_name].some((v) => v?.toLowerCase().includes(q));
    });
  }, [records, search, ratingFilter, sourceFilter]);

  function exportCsv() {
    const quote = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const header = ['Submitted (PKT)', 'Branch', 'Branch code', 'Department', 'Ticket', 'Rating', 'Topics', 'Complaint', 'Source', 'Comment'];
    const lines = filtered.map((r) => [
      formatWhen(r.submitted_at), r.branch_name, r.branch_code, r.department_name, r.ticket_number ?? '',
      r.rating ?? '', r.categories.map((c) => FEEDBACK_TOPIC_LABELS[c] ?? c).join('; '), r.is_complaint ? 'Yes' : 'No',
      channelLabel(r.channel), r.comments ?? '',
    ].map(quote).join(','));
    const blob = new Blob([`\ufeff${[header.map(quote).join(','), ...lines].join('\r\n')}`], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `feedback_${selectedBranch?.code ?? 'all-branches'}_${range.start}_${range.end}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    void logReportExport({
      reportType: 'feedback', format: 'csv', branchId: selectedBranchId ?? undefined,
      dateRange: `${range.start}..${range.end}`, recordCount: filtered.length,
    });
  }

  const periodText = `${shortDate(range.start)} – ${shortDate(range.end)}`;

  return (
    <div className="module-container">
      <PageHeader
        icon={<MessageSquareText size={20} />}
        title={selectedBranch ? `Feedback — ${selectedBranch.name}` : 'Feedback'}
        subtitle={`Ratings and comments from applicants, by branch · ${periodText} (PKT)`}
        actions={
          <>
            {selectedBranch && hasGlobalAccess && (
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => onChangeSelectedBranch(null)}>
                <ArrowLeft size={14} /> All branches
              </button>
            )}
            <button type="button" className="btn btn-secondary btn-sm" onClick={exportCsv} disabled={filtered.length === 0}>
              <Download size={14} /> Export CSV
            </button>
            <button type="button" className="btn btn-primary btn-sm" onClick={() => void load()} disabled={loading}>
              <RefreshCw size={14} className={loading ? 'spin' : ''} /> Refresh
            </button>
          </>
        }
      />

      <div className="toolbar-card">
        <div className="analytics-controls-grid">
          <div className="form-group">
            <label htmlFor="fb-branch">Branch</label>
            <select id="fb-branch" value={selectedBranchId ?? 'all'} onChange={(e) => onChangeSelectedBranch(e.target.value === 'all' ? null : e.target.value)}>
              <option value="all">All branches ({access.branches.length})</option>
              {access.branches.map((b) => <option key={b.id} value={b.id}>{b.name} ({b.code})</option>)}
            </select>
          </div>
          <div className="form-group">
            <label htmlFor="fb-period">Period</label>
            <select id="fb-period" value={period} onChange={(e) => setPeriod(e.target.value as Period)}>
              <option value="7d">Last 7 days</option>
              <option value="30d">Last 30 days</option>
              <option value="90d">Last 90 days</option>
            </select>
          </div>
        </div>
      </div>

      {error && (
        <div className="notice-banner notice-error" role="alert">
          <AlertTriangle size={15} /> <span>{error}</span>
        </div>
      )}

      <div className="metric-grid">
        <StatCard label="Responses" value={loading ? '—' : total.toLocaleString()} pending={loading}
          detail={records.length ? `${publicShare}% from the public portal` : 'No feedback in this period'}
          icon={<MessageSquareText size={16} />} trend={days.map((d) => d.total)} />
        <StatCard label="Average rating" value={loading ? '—' : total ? `${(summary?.avg_rating ?? 0).toFixed(1)} / 5` : '—'} pending={loading}
          detail="Target 4.0 or higher" icon={<Star size={16} />}
          accent={total && (summary?.avg_rating ?? 0) < 3.5 ? 'red' : 'none'} />
        <StatCard label="Satisfied (4–5 stars)" value={loading ? '—' : total ? `${(summary?.csat_score ?? 0).toFixed(0)}%` : '—'} pending={loading}
          detail={`${(breakdown.stars_4 + breakdown.stars_5).toLocaleString()} applicants`} icon={<ThumbsUp size={16} />} />
        <StatCard label="Poor (1–2 stars)" value={loading ? '—' : poorCount.toLocaleString()} pending={loading}
          detail={complaints ? `${complaints} marked as complaint` : 'No formal complaints'} icon={<ThumbsDown size={16} />}
          accent={poorCount > 0 ? 'amber' : 'none'} />
      </div>

      <div className="viz-grid-2">
        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>Rating Distribution</h2>
              <p>How applicants rated their visit · select a row to filter the list</p>
            </div>
          </div>
          <div className="panel-body">
            <BarList
              rows={[5, 4, 3, 2, 1].map((n) => ({
                key: String(n),
                label: `${n} star${n === 1 ? '' : 's'}`,
                sublabel: RATING_WORDS[n],
                value: breakdown[`stars_${n}` as keyof typeof breakdown],
                color: RATING_COLORS[n],
              }))}
              valueFormat={(v) => (ratedCount ? `${v} · ${ratingShare({ count: v })}%` : String(v))}
              onSelect={(key) => setRatingFilter(Number(key) <= 2 ? 'poor' : (key as RatingFilter))}
              emptyText="No ratings yet"
            />
          </div>
        </section>

        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>Average Rating per Day</h2>
              <p>Days with at least one response · target 4.0</p>
            </div>
          </div>
          <div className="panel-body">
            {ratedDays.length < 2 ? (
              <p className="viz-empty">Not enough days with feedback to show a trend.</p>
            ) : (
              <LineChart
                labels={ratedDays.map((d) => shortDate(d.date))}
                series={[{ key: 'avg', name: 'Average rating', color: 'var(--series-1)', values: ratedDays.map((d) => d.avg) }]}
                valueFormat={(v) => v.toFixed(1)}
                reference={{ value: 4, label: 'Target 4.0' }}
                area={false}
                height={220}
                ariaLabel="Average feedback rating per day"
              />
            )}
          </div>
        </section>
      </div>

      {!selectedBranch && branchRows.length > 1 && (
        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>Branch Comparison</h2>
              <p>Satisfaction by branch {PERIOD_LABEL[period]} · select a branch to open its feedback</p>
            </div>
          </div>
          <div className="viz-grid-2 even fb-compare">
            <div className="panel-body">
              <h3 className="panel-subhead">Average rating</h3>
              <BarList
                rows={comparison.map((r) => ({
                  key: r.branchId,
                  label: r.branchName,
                  sublabel: `${r.responses} response${r.responses === 1 ? '' : 's'}`,
                  value: r.avgRating,
                  color: r.responses === 0 ? 'var(--viz-neutral)' : r.avgRating < 3.5 ? 'var(--status-critical)' : 'var(--series-1)',
                }))}
                max={5}
                reference={{ value: 4, label: 'Target 4.0' }}
                valueFormat={(v) => (v ? v.toFixed(1) : '—')}
                onSelect={(id) => onChangeSelectedBranch(id)}
              />
            </div>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Branch</th>
                    <th className="col-right">Responses</th>
                    <th className="col-right">Avg rating</th>
                    <th className="col-right">Satisfied</th>
                    <th className="col-right">Poor</th>
                  </tr>
                </thead>
                <tbody>
                  {comparison.map((r) => (
                    <tr key={r.branchId} className="clickable-row" onClick={() => onChangeSelectedBranch(r.branchId)}>
                      <td><strong>{r.branchName}</strong></td>
                      <td className="col-right">{r.responses}</td>
                      <td className={`col-right ${r.responses && r.avgRating === bestAvg ? 'cell-best' : ''} ${r.responses && r.avgRating === worstAvg ? 'cell-worst' : ''}`}>
                        {r.responses ? r.avgRating.toFixed(1) : '—'}
                      </td>
                      <td className="col-right">{r.responses ? `${r.satisfiedPct.toFixed(0)}%` : '—'}</td>
                      <td className="col-right">{r.poor || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </section>
      )}

      <div className="viz-grid-2">
        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>Findings &amp; Recommendations</h2>
              <p>Based on ratings, topics and complaints {PERIOD_LABEL[period]}</p>
            </div>
          </div>
          <FindingsList
            findings={findings}
            emptyText={total ? 'Feedback is within target. No action needed.' : 'No feedback yet for this period.'}
            onOpenBranch={selectedBranch ? undefined : (id) => onChangeSelectedBranch(id)}
          />
        </section>

        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>What Applicants Mention</h2>
              <p>Topics selected in feedback, with how often they appear in poor ratings</p>
            </div>
          </div>
          <div className="panel-body">
            <BarList rows={topics} emptyText="No topics selected yet" />
          </div>
        </section>
      </div>

      <div className="viz-grid-2">
        <section className="panel fb-highlight-panel bad">
          <div className="panel-heading">
            <div>
              <h2><ThumbsDown size={16} /> Needs Attention</h2>
              <p>Latest poor ratings (1–2 stars) and complaints</p>
            </div>
            {attention.length > 0 && (
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setRatingFilter('poor')}>View all</button>
            )}
          </div>
          <HighlightList items={attention} empty="No poor ratings in this period." onOpen={setSelected} />
        </section>

        <section className="panel fb-highlight-panel good">
          <div className="panel-heading">
            <div>
              <h2><Smile size={16} /> Praised</h2>
              <p>Latest 5-star feedback</p>
            </div>
            {praise.length > 0 && (
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setRatingFilter('5')}>View all</button>
            )}
          </div>
          <HighlightList items={praise} empty="No 5-star feedback in this period yet." onOpen={setSelected} />
        </section>
      </div>

      <section className="panel directory-panel">
        <div className="panel-heading">
          <div>
            <h2>All Feedback</h2>
            <p>Poor ratings are marked red and 5-star ratings green · select a row for details</p>
          </div>
          <span className="record-count">
            {filtered.length} shown{totalRecords > records.length ? ` · latest ${records.length} of ${totalRecords}` : ''}
          </span>
        </div>

        <div className="toolbar-card fb-toolbar">
          <div className="toolbar-left">
            <SearchInput value={search} onChange={setSearch} placeholder="Search comments, ticket or branch…" className="filter-search" />
            <select className="toolbar-select" value={ratingFilter} onChange={(e) => setRatingFilter(e.target.value as RatingFilter)} aria-label="Rating">
              <option value="all">All ratings</option>
              <option value="5">5 stars (very good)</option>
              <option value="4">4 stars (good)</option>
              <option value="3">3 stars (average)</option>
              <option value="poor">1–2 stars (poor)</option>
              <option value="complaints">Complaints only</option>
            </select>
            <select className="toolbar-select" value={sourceFilter} onChange={(e) => setSourceFilter(e.target.value as SourceFilter)} aria-label="Source">
              <option value="all">All sources</option>
              <option value="public">Public portal</option>
              <option value="branch">Branch kiosk</option>
            </select>
            {(search || ratingFilter !== 'all' || sourceFilter !== 'all') && (
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setSearch(''); setRatingFilter('all'); setSourceFilter('all'); }}>
                Clear filters
              </button>
            )}
          </div>
        </div>

        {filtered.length === 0 ? (
          <EmptyState
            icon={<MessageSquareText size={28} />}
            title={records.length === 0 ? 'No feedback yet' : 'No matching feedback'}
            text={records.length === 0
              ? 'Feedback submitted through the public portal or branch kiosks will appear here.'
              : 'Change the search or filters to see more feedback.'}
          />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Submitted</th>
                  <th>Rating</th>
                  <th>Branch</th>
                  <th>Comment</th>
                  <th>Topics</th>
                  <th>Source</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((r) => (
                  <tr key={r.id} className={`clickable-row fb-row ${tone(r)}`} onClick={() => setSelected(r)}>
                    <td className="fb-when">{formatWhen(r.submitted_at)}</td>
                    <td>
                      <Stars rating={r.rating} />
                      {r.is_complaint && <span className="fb-tag bad">Complaint</span>}
                    </td>
                    <td>
                      <strong>{r.branch_name}</strong>
                      <span className="sub-id">{r.department_name}{r.ticket_number ? ` · ${r.ticket_number}` : ''}</span>
                    </td>
                    <td className="fb-comment">{r.comments || <span className="muted-dash">No comment</span>}</td>
                    <td className="fb-topics">{r.categories.map((c) => FEEDBACK_TOPIC_LABELS[c] ?? c).join(', ') || '—'}</td>
                    <td>{channelLabel(r.channel)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {totalRecords > records.length && (
          <div className="fb-more">
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadMore()} disabled={loadingMore}>
              {loadingMore ? 'Loading…' : `Load ${Math.min(PAGE_SIZE, totalRecords - records.length)} more`}
            </button>
          </div>
        )}
      </section>

      <Modal isOpen={Boolean(selected)} onClose={() => setSelected(null)} title="Feedback Details"
        subtitle={selected ? `${selected.branch_name} · ${formatWhen(selected.submitted_at)} (PKT)` : ''} maxWidth="560px">
        {selected && (
          <div className="fb-detail">
            <div className={`fb-detail-rating ${tone(selected)}`}>
              <Stars rating={selected.rating} />
              <strong>{selected.rating !== null ? `${selected.rating} / 5 · ${RATING_WORDS[selected.rating]}` : 'Not rated'}</strong>
              {selected.is_complaint && <span className="fb-tag bad">Complaint</span>}
            </div>
            <blockquote className="fb-detail-comment">{selected.comments || 'No written comment.'}</blockquote>
            <dl className="fb-detail-grid">
              <div><dt>Branch</dt><dd>{selected.branch_name} ({selected.branch_code})</dd></div>
              <div><dt>Department</dt><dd>{selected.department_name}</dd></div>
              <div><dt>Ticket</dt><dd>{selected.ticket_number || '—'}</dd></div>
              <div><dt>Source</dt><dd>{channelLabel(selected.channel)}</dd></div>
              <div><dt>Topics</dt><dd>{selected.categories.map((c) => FEEDBACK_TOPIC_LABELS[c] ?? c).join(', ') || '—'}</dd></div>
              <div><dt>Language</dt><dd>{selected.language === 'ur' ? 'Urdu' : selected.language === 'en' ? 'English' : selected.language || '—'}</dd></div>
            </dl>
          </div>
        )}
      </Modal>
    </div>
  );
}

function HighlightList({ items, empty, onOpen }: { items: FeedbackRecord[]; empty: string; onOpen: (r: FeedbackRecord) => void }) {
  if (items.length === 0) return <p className="viz-empty fb-highlight-empty">{empty}</p>;
  return (
    <ul className="fb-highlight-list">
      {items.map((r) => (
        <li key={r.id}>
          <button type="button" onClick={() => onOpen(r)}>
            <div className="fb-highlight-top">
              <Stars rating={r.rating} />
              {r.is_complaint && <span className="fb-tag bad">Complaint</span>}
              <span className="fb-highlight-when">{formatWhen(r.submitted_at)}</span>
            </div>
            <p className="fb-highlight-comment">{r.comments || 'No written comment.'}</p>
            <span className="fb-highlight-meta">
              {r.branch_name} · {r.department_name}{r.ticket_number ? ` · ${r.ticket_number}` : ''}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}
