import { useState, useEffect, useCallback, useMemo } from 'react';
import {
  MessageSquare,
  Building2,
  ThumbsUp,
  ShieldAlert,
  Smile,
  Lock,
  Star,
  RefreshCw,
  Search,
  Filter,
  Download,
  Calendar,
  Eye,
  X,
} from 'lucide-react';
import type { PortalAccess, FeedbackSummaryPayload, FeedbackRecord } from '../lib/types';
import { StatCard } from '../components/common/StatCard';
import { Badge } from '../components/common/Badge';
import { EmptyState } from '../components/common/EmptyState';
import { SyncNoticeBanner } from '../components/common/SyncNoticeBanner';
import { loadFeedbackSummary, loadFeedbackList, logReportExport } from '../lib/data';

interface FeedbackManagementProps {
  access: PortalAccess;
  hasGlobalAccess: boolean;
}

export function FeedbackManagement({ access, hasGlobalAccess }: FeedbackManagementProps) {
  const [selectedBranchId, setSelectedBranchId] = useState('all');
  const [selectedRating, setSelectedRating] = useState<number>(0);
  const [selectedCategory, setSelectedCategory] = useState<string>('all');
  const [searchTerm, setSearchTerm] = useState('');
  const [dateRange, setDateRange] = useState<'7d' | '30d' | '90d' | 'all'>('30d');

  const [summary, setSummary] = useState<FeedbackSummaryPayload | null>(null);
  const [feedbacks, setFeedbacks] = useState<FeedbackRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedItem, setSelectedItem] = useState<FeedbackRecord | null>(null);

  const { startDate, endDate } = useMemo(() => {
    if (dateRange === 'all') return { startDate: undefined, endDate: undefined };
    const now = new Date();
    const past = new Date();
    const days = dateRange === '7d' ? 7 : dateRange === '30d' ? 30 : 90;
    past.setDate(now.getDate() - days);
    return {
      startDate: past.toISOString().split('T')[0],
      endDate: now.toISOString().split('T')[0],
    };
  }, [dateRange]);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [sumRes, listRes] = await Promise.all([
        loadFeedbackSummary({
          branchId: selectedBranchId,
          startDate,
          endDate,
        }),
        loadFeedbackList({
          branchId: selectedBranchId,
          rating: selectedRating,
          category: selectedCategory,
          startDate,
          endDate,
          search: searchTerm,
          limit: 100,
          offset: 0,
        }),
      ]);
      setSummary(sumRes);
      setFeedbacks(listRes);
    } catch (err) {
      console.error('Failed to load feedback data:', err);
    } finally {
      setLoading(false);
    }
  }, [selectedBranchId, selectedRating, selectedCategory, startDate, endDate, searchTerm]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  function exportCsv() {
    if (feedbacks.length === 0) return;
    const headers = ['Date', 'Branch', 'Ticket Number', 'Department', 'Rating', 'Category', 'Remarks', 'Platform'];
    const rows = feedbacks.map((f) => [
      f.submitted_at,
      `"${f.branch_name}"`,
      f.ticket_number || 'General',
      `"${f.department_name}"`,
      f.rating ?? 'Unrated',
      f.category || f.categories?.[0] || 'overall_experience',
      `"${(f.comment || f.comments || '').replace(/"/g, '""')}"`,
      f.client_platform || f.channel,
    ]);
    const csvContent = 'data:text/csv;charset=utf-8,' + [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
    const encodedUri = encodeURI(csvContent);
    const link = document.createElement('a');
    link.setAttribute('href', encodedUri);
    link.setAttribute('download', `feedback_export_${dateRange}_${new Date().toISOString().split('T')[0]}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);

    logReportExport({
      reportType: 'feedback_management',
      format: 'csv',
      branchId: selectedBranchId !== 'all' ? selectedBranchId : undefined,
      dateRange,
      recordCount: feedbacks.length,
    });
  }

  const categoryLabels: Record<string, string> = {
    overall_experience: 'Overall Experience',
    service_quality: 'Service Quality',
    waiting_time: 'Waiting Time',
    staff_behavior: 'Staff Behavior',
    facilities: 'Facilities',
  };

  return (
    <div className="module-container">
      <SyncNoticeBanner moduleName="Feedback Management & Citizen Experience" />

      {/* Filter Toolbar */}
      <div className="toolbar-card">
        <div className="toolbar-left">
          <div className="filter-select-wrap">
            <Building2 size={14} className="filter-icon" />
            <select
              value={selectedBranchId}
              onChange={(e) => setSelectedBranchId(e.target.value)}
              className="toolbar-select"
            >
              <option value="all">All Authorized Branches ({access.branches.length})</option>
              {access.branches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name} ({b.code})
                </option>
              ))}
            </select>
          </div>

          <div className="filter-select-wrap">
            <Calendar size={14} className="filter-icon" />
            <select
              value={dateRange}
              onChange={(e) => setDateRange(e.target.value as any)}
              className="toolbar-select"
            >
              <option value="7d">Last 7 Days</option>
              <option value="30d">Last 30 Days</option>
              <option value="90d">Last 90 Days</option>
              <option value="all">All Time</option>
            </select>
          </div>

          <div className="filter-select-wrap">
            <Star size={14} className="filter-icon" />
            <select
              value={selectedRating}
              onChange={(e) => setSelectedRating(Number(e.target.value))}
              className="toolbar-select"
            >
              <option value={0}>All Star Ratings</option>
              <option value={5}>5 Stars Only</option>
              <option value={4}>4 Stars</option>
              <option value={3}>3 Stars</option>
              <option value={2}>2 Stars</option>
              <option value={1}>1 Star</option>
            </select>
          </div>

          <div className="filter-select-wrap">
            <Filter size={14} className="filter-icon" />
            <select
              value={selectedCategory}
              onChange={(e) => setSelectedCategory(e.target.value)}
              className="toolbar-select"
            >
              <option value="all">All Categories</option>
              <option value="overall_experience">Overall Experience</option>
              <option value="service_quality">Service Quality</option>
              <option value="waiting_time">Waiting Time</option>
              <option value="staff_behavior">Staff Behavior</option>
              <option value="facilities">Facilities</option>
            </select>
          </div>
        </div>

        <div className="toolbar-right">
          <button type="button" className="toolbar-btn" onClick={loadData} title="Refresh feedback">
            <RefreshCw size={14} className={loading ? 'spin' : ''} />
            <span>Refresh</span>
          </button>
          <button
            type="button"
            className="toolbar-btn btn-export"
            onClick={exportCsv}
            disabled={feedbacks.length === 0}
            title="Export feedback to CSV"
          >
            <Download size={14} />
            <span>Export CSV</span>
          </button>
        </div>
      </div>

      {/* CSAT / NPS Metrics Grid */}
      <div className="metric-grid">
        <StatCard
          label="Customer Satisfaction (CSAT)"
          value={summary && summary.total_responses > 0 ? `${summary.csat_score}%` : '—'}
          detail={summary && summary.total_responses > 0 ? `${summary.rating_breakdown.stars_5 + summary.rating_breakdown.stars_4} satisfied (4-5★)` : 'No ratings recorded'}
          icon={<Smile size={18} />}
          tone="green"
        />
        <StatCard
          label="Net Promoter Score (NPS)"
          value={summary && summary.total_responses > 0 ? (summary.nps_score > 0 ? `+${summary.nps_score}` : `${summary.nps_score}`) : '—'}
          detail={summary && summary.total_responses > 0 ? `${summary.rating_breakdown.stars_5} Promoters vs ${summary.rating_breakdown.stars_1 + summary.rating_breakdown.stars_2} Detractors` : 'Calculating benchmark'}
          icon={<ThumbsUp size={18} />}
          tone="blue"
        />
        <StatCard
          label="Total Responses"
          value={summary ? summary.total_responses.toString() : '0'}
          detail={summary && summary.total_responses > 0 ? `Average: ${summary.avg_rating} / 5.0` : 'Awaiting citizen input'}
          icon={<MessageSquare size={18} />}
          tone="violet"
        />
        <StatCard
          label="Privacy Minimization"
          value="100%"
          detail="Decoupled from citizen CNIC/name"
          icon={<Lock size={18} />}
          tone="amber"
        />
      </div>

      {/* Breakdown Grid: Star Distribution & Categories */}
      {summary && summary.total_responses > 0 && (() => {
        const ratedCount =
          summary.rating_breakdown.stars_5 +
          summary.rating_breakdown.stars_4 +
          summary.rating_breakdown.stars_3 +
          summary.rating_breakdown.stars_2 +
          summary.rating_breakdown.stars_1;
        return (
        <div className="feedback-analytics-row">
          {/* Star Distribution Bar Panel */}
          <section className="panel star-dist-panel">
            <div className="panel-heading">
              <div>
                <h2>Rating Distribution</h2>
                <p>Breakdown across 1 to 5 star scores ({ratedCount} rated)</p>
              </div>
              <Badge variant="blue">Avg {summary.avg_rating} / 5.0</Badge>
            </div>

            <div className="star-dist-list">
              {[
                { stars: 5, count: summary.rating_breakdown.stars_5, color: 'bar-green' },
                { stars: 4, count: summary.rating_breakdown.stars_4, color: 'bar-blue' },
                { stars: 3, count: summary.rating_breakdown.stars_3, color: 'bar-amber' },
                { stars: 2, count: summary.rating_breakdown.stars_2, color: 'bar-orange' },
                { stars: 1, count: summary.rating_breakdown.stars_1, color: 'bar-red' },
              ].map((item) => {
                const pct = ratedCount > 0 ? Math.round((item.count / ratedCount) * 100) : 0;
                return (
                  <div key={item.stars} className="star-dist-item">
                    <div className="star-dist-label">
                      <span>{item.stars} Stars</span>
                      <Star size={13} fill="#f59e0b" stroke="#f59e0b" />
                    </div>
                    <div className="star-dist-track">
                      <div className={`star-dist-fill ${item.color}`} style={{ width: `${pct}%` }} />
                    </div>
                    <div className="star-dist-count">
                      <span>{item.count}</span>
                      <small>({pct}%)</small>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          {/* Category Classification Panel */}
          <section className="panel category-dist-panel">
            <div className="panel-heading">
              <div>
                <h2>Feedback Categories</h2>
                <p>Distribution by aspect of citizen experience</p>
              </div>
              <Badge variant="green">5 Categorized Streams</Badge>
            </div>

            <div className="category-chips-overview">
              {Object.entries(categoryLabels).map(([key, label]) => {
                const count = (summary.category_breakdown as any)[key] || 0;
                const pct = summary.total_responses > 0 ? Math.round((count / summary.total_responses) * 100) : 0;
                return (
                  <div key={key} className="cat-metric-box">
                    <div className="cat-metric-header">
                      <span className="cat-metric-title">{label}</span>
                      <span className="cat-metric-count">{count}</span>
                    </div>
                    <div className="cat-metric-track">
                      <div className="cat-metric-bar" style={{ width: `${pct}%` }} />
                    </div>
                    <span className="cat-metric-pct">{pct}% of responses</span>
                  </div>
                );
              })}
            </div>
          </section>
        </div>
        );
      })()}

      {/* Feedback Feed Panel */}
      <section className="panel directory-panel">
        <div className="panel-heading">
          <div className="heading-left">
            <h2>Customer Ratings &amp; Feedbacks Ledger</h2>
            <p>Citizen service evaluations synchronized from branch tablets and mobile QR tracking</p>
          </div>
          <div className="heading-right-search">
            <div className="search-input-wrap">
              <Search size={14} className="search-icon" />
              <input
                type="text"
                placeholder="Search ticket, remarks, branch..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="table-search-input"
              />
            </div>
            <span className="record-count">{feedbacks.length} REVIEWS</span>
          </div>
        </div>

        {feedbacks.length === 0 ? (
          <EmptyState
            icon={<MessageSquare size={32} />}
            title="No Feedback Records Matching Filters"
            text="Citizen ratings submitted via physical counter tablets or the mobile QR queue interface will appear here in real-time."
          />
        ) : (
          <div className="table-responsive">
            <table className="portal-table">
              <thead>
                <tr>
                  <th>Submitted At</th>
                  <th>Branch</th>
                  <th>Ticket</th>
                  <th>Department</th>
                  <th>Rating</th>
                  <th>Category</th>
                  <th>Citizen Remarks</th>
                  <th>Platform</th>
                  <th className="text-right">Action</th>
                </tr>
              </thead>
              <tbody>
                {feedbacks.map((f) => (
                  <tr key={f.feedback_id} className="hover-row">
                    <td className="text-muted text-nowrap">
                      {new Date(f.submitted_at).toLocaleString([], {
                        month: 'short',
                        day: 'numeric',
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </td>
                    <td>
                      <strong>{f.branch_name}</strong>
                      <span className="code-subtle"> ({f.branch_code})</span>
                    </td>
                    <td>
                      <span className="ticket-badge-pill">{f.ticket_number || 'General'}</span>
                    </td>
                    <td>{f.department_name}</td>
                    <td>
                      {f.rating !== null ? (
                        <div className="star-display-inline">
                          {[1, 2, 3, 4, 5].map((s) => (
                            <Star
                              key={s}
                              size={12}
                              fill={s <= (f.rating ?? 0) ? '#f59e0b' : 'none'}
                              stroke={s <= (f.rating ?? 0) ? '#f59e0b' : '#cbd5e1'}
                            />
                          ))}
                          <span className="rating-num-tag">{f.rating}/5</span>
                        </div>
                      ) : (
                        <span className="text-muted-italic">Unrated</span>
                      )}
                    </td>
                    <td>
                      <span className="category-pill-tag">
                        {categoryLabels[f.category || f.categories?.[0] || 'overall_experience'] || f.category || f.categories?.[0]}
                      </span>
                    </td>
                    <td className="comment-cell">
                      {f.comment ? (
                        <span className="comment-text-preview truncate" title={f.comment}>
                          {f.comment}
                        </span>
                      ) : (
                        <span className="text-muted-italic">No remarks provided</span>
                      )}
                    </td>
                    <td>
                      <Badge variant={f.client_platform === 'public_web' || f.client_platform === 'mobile_web' || f.client_platform === 'mobile_qr' ? 'blue' : 'gray'}>
                        {f.client_platform === 'public_web'
                          ? 'Public Web'
                          : f.client_platform === 'mobile_web' || f.client_platform === 'mobile_qr'
                          ? 'Mobile QR'
                          : f.client_platform === 'web_portal'
                          ? 'Web Portal'
                          : 'Tablet Kiosk'}
                      </Badge>
                    </td>
                    <td className="text-right">
                      <button
                        type="button"
                        className="btn-icon-subtle"
                        onClick={() => setSelectedItem(f)}
                        title="View complete feedback details"
                      >
                        <Eye size={14} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <div className="panel-footnote">
          <ShieldAlert size={14} />
          PII Minimization Protocol: In accordance with QMS security guidelines, feedback records are strictly decoupled from citizen identity and national ID numbers. Scope: {hasGlobalAccess ? 'Organization-wide' : 'Assigned branch'}.
        </div>
      </section>

      {/* Detail Modal */}
      {selectedItem && (
        <div className="modal-backdrop" onClick={() => setSelectedItem(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div className="modal-title-wrap">
                <MessageSquare size={18} className="text-blue" />
                <h3>Citizen Feedback Record</h3>
              </div>
              <button type="button" className="modal-close-btn" onClick={() => setSelectedItem(null)}>
                <X size={16} />
              </button>
            </div>

            <div className="modal-body">
              <div className="detail-grid">
                <div className="detail-item">
                  <span className="detail-label">Ticket Reference</span>
                  <div className="ticket-hero-small">{selectedItem.ticket_number || 'General (No Ticket)'}</div>
                </div>

                <div className="detail-item">
                  <span className="detail-label">Rating</span>
                  {selectedItem.rating !== null ? (
                    <div className="star-display-inline">
                      {[1, 2, 3, 4, 5].map((s) => (
                        <Star
                          key={s}
                          size={16}
                          fill={s <= (selectedItem.rating ?? 0) ? '#f59e0b' : 'none'}
                          stroke={s <= (selectedItem.rating ?? 0) ? '#f59e0b' : '#cbd5e1'}
                        />
                      ))}
                      <strong> {selectedItem.rating} / 5 Stars</strong>
                    </div>
                  ) : (
                    <p className="text-muted-italic">Unrated (questionnaire without star rating)</p>
                  )}
                </div>

                <div className="detail-item">
                  <span className="detail-label">Branch</span>
                  <p>{selectedItem.branch_name} ({selectedItem.branch_code})</p>
                </div>

                <div className="detail-item">
                  <span className="detail-label">Department</span>
                  <p>{selectedItem.department_name}</p>
                </div>

                <div className="detail-item">
                  <span className="detail-label">Feedback Category</span>
                  <Badge variant="blue">
                    {categoryLabels[selectedItem.category || selectedItem.categories?.[0] || 'overall_experience'] || selectedItem.category || selectedItem.categories?.[0]}
                  </Badge>
                </div>

                <div className="detail-item">
                  <span className="detail-label">Submission Channel</span>
                  <Badge variant="gray">{selectedItem.client_platform || selectedItem.channel}</Badge>
                </div>

                <div className="detail-item full-width">
                  <span className="detail-label">Citizen Remarks</span>
                  <div className="remarks-quote-box">
                    {selectedItem.comment || selectedItem.comments ? (
                      `"${selectedItem.comment || selectedItem.comments}"`
                    ) : (
                      <em className="text-muted">No additional remarks provided.</em>
                    )}
                  </div>
                </div>

                <div className="detail-item">
                  <span className="detail-label">Submission Timestamp</span>
                  <p>{new Date(selectedItem.submitted_at).toLocaleString()}</p>
                </div>

                <div className="detail-item">
                  <span className="detail-label">Ingested in Cloud</span>
                  <p>{selectedItem.ingested_at ? new Date(selectedItem.ingested_at).toLocaleString() : 'Synchronized'}</p>
                </div>
              </div>
            </div>

            <div className="modal-footer">
              <button type="button" className="toolbar-btn" onClick={() => setSelectedItem(null)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
