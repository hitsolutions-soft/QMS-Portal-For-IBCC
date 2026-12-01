import { useEffect, useState, useCallback } from 'react';
import {
  ShieldCheck,
  RefreshCw,
  Clock3,
  Users,
  Radio,
  Building2,
  CheckCircle2,
  AlertTriangle,
  Star,
  Send,
  Languages,
  Check,
  HelpCircle,
} from 'lucide-react';
import { fetchPublicQueueStatus, submitPublicFeedback } from '../lib/data';
import type { PublicQueueTrackingData } from '../lib/types';

interface PublicQueueTrackProps {
  initialToken?: string;
}

type Lang = 'en' | 'ur';

const DICT = {
  en: {
    appTitle: 'HITZ QMS · LIVE QUEUE',
    orgName: 'Inter-Board Coordination Commission (IBCC)',
    tokenInputLabel: 'Enter Ticket Tracking Token',
    tokenPlaceholder: 'e.g. tok_sec_... or scan QR',
    trackBtn: 'Track Queue',
    yourTicket: 'YOUR TICKET NUMBER',
    branch: 'Branch',
    department: 'Department',
    status: 'Live Status',
    waiting: 'Waiting in Queue',
    serving: 'Now Serving at Counter',
    completed: 'Service Completed',
    skipped: 'Ticket Skipped',
    held: 'Ticket Held',
    cancelled: 'Ticket Cancelled',
    unknownStatus: 'Status Unknown',
    servingTicket: 'Currently Serving',
    queuePos: 'Queue Position',
    aheadCount: 'citizen(s) ahead of you',
    estWait: 'Estimated Wait',
    mins: 'mins',
    calcWait: 'Calculating wait time...',
    lastUpdate: 'Last Updated',
    cloudSnapshot: 'Cloud State: Displaying latest synchronized snapshot from branch.',
    autoRefreshBadge: 'Auto-refreshing every 15s',
    refreshNow: 'Refresh',
    feedbackTitle: 'Rate Your Service Experience',
    feedbackSubtitle: 'Your feedback helps improve public service quality. No personal details collected.',
    star1: 'Very Poor',
    star2: 'Poor',
    star3: 'Average',
    star4: 'Good',
    star5: 'Excellent',
    categoryLabel: 'Feedback Category',
    catQuality: 'Service Quality',
    catWait: 'Waiting Time',
    catStaff: 'Staff Behavior',
    catFacility: 'Facilities',
    catOverall: 'Overall Experience',
    commentLabel: 'Optional Remarks (Do NOT include CNIC, phone, or name)',
    commentPlaceholder: 'Share comments regarding your counter experience...',
    piiWarning: 'Please remove phone numbers, CNIC, or personal names from feedback.',
    submitFeedback: 'Submit Anonymous Feedback',
    feedbackSuccess: 'Thank you! Your feedback has been recorded anonymously.',
    feedbackSubmittedAlready: 'Feedback has already been submitted for this ticket.',
    invalidToken: 'Invalid or Expired Tracking Token',
    invalidTokenDetail: 'The tracking QR code or token provided could not be found or has expired. Please check your physical receipt or contact the branch reception.',
    securityNote: 'Cryptographically protected opaque tracking. Zero personal information is exposed.',
    branchDisconnectedTitle: 'Branch Disconnected / Offline',
    branchDisconnectedBody: 'The local branch queue server is currently disconnected from cloud synchronization. Displaying the last synchronized snapshot from {time}. New tickets or counter calls at the branch will not appear here until reconnection.',
    lastBranchSync: 'Branch Sync Timestamp:',
    syncAwaiting: 'Awaiting sync',
  },
  ur: {
    appTitle: 'ہٹز کیو ایم ایس · لائیو قطار',
    orgName: 'انٹر بورڈ کوآرڈینیشن کمیشن (IBCC)',
    tokenInputLabel: 'ٹکٹ ٹریکنگ ٹوکن درج کریں',
    tokenPlaceholder: 'مثال: tok_sec_... یا کیو آر اسکین کریں',
    trackBtn: 'ٹریک کریں',
    yourTicket: 'آپ کا ٹکٹ نمبر',
    branch: 'برانچ',
    department: 'متعلقہ شعبہ',
    status: 'موجودہ صورتحال',
    waiting: 'قطار میں منتظر',
    serving: 'کاؤنٹر پر بلایا گیا ہے',
    completed: 'خدمت مکمل ہو چکی ہے',
    skipped: 'غیر حاضر / چھوڑ دیا گیا',
    held: 'روکا گیا ہے',
    cancelled: 'منسوخ شدہ',
    unknownStatus: 'نامعلوم حالت',
    servingTicket: 'موجودہ زیرِ سروس ٹکٹ',
    queuePos: 'قطار میں آپ کی باری',
    aheadCount: 'شہری آپ سے آگے ہیں',
    estWait: 'متوقع انتظار',
    mins: 'منٹ',
    calcWait: 'وقت کا تخمینہ لگایا جا رہا ہے...',
    lastUpdate: 'آخری اپ ڈیٹ',
    cloudSnapshot: 'کلاؤڈ سنیپ شاٹ: برانچ کا تازہ ترین مطابقت شدہ ریکارڈ دکھایا جا رہا ہے۔',
    autoRefreshBadge: 'ہر 15 سیکنڈ میں خودکار تازہ کاری',
    refreshNow: 'تازہ کریں',
    feedbackTitle: 'اپنی رائے اور تجربہ شیئر کریں',
    feedbackSubtitle: 'آپ کی رائے حکومتی خدمات کو بہتر بنانے میں مدد دیتی ہے۔ کوئی ذاتی معلومات محفوظ نہیں کی جاتیں۔',
    star1: 'نہایت غیر تسلی بخش',
    star2: 'غیر تسلی بخش',
    star3: 'مناسب',
    star4: 'اچھا',
    star5: 'شاندار',
    categoryLabel: 'رائے کا زمرہ',
    catQuality: 'خدمت کا معیار',
    catWait: 'انتظار کا وقت',
    catStaff: 'عملے کا رویہ',
    catFacility: 'دفتر کی سہولیات',
    catOverall: 'مجموعی تاثر',
    commentLabel: 'اختیاری رائے (شناختی کارڈ نمبر یا فون نمبر درج نہ کریں)',
    commentPlaceholder: 'کاؤنٹر کے تجربے کے بارے میں اپنی رائے لکھیں...',
    piiWarning: 'برائے مہربانی شناختی کارڈ یا فون نمبر تبصرے میں نہ لکھیں۔',
    submitFeedback: 'بے نام رائے جمع کروائیں',
    feedbackSuccess: 'شکریہ! آپ کی قیمتی رائے محفوظ کر لی گئی ہے۔',
    feedbackSubmittedAlready: 'اس ٹکٹ کے لیے رائے پہلے ہی جمع ہو چکی ہے۔',
    invalidToken: 'غلط یا زائد المیعاد ٹریکنگ ٹوکن',
    invalidTokenDetail: 'فراہم کردہ کیو آر کوڈ یا ٹوکن ریکارڈ میں نہیں مل سکا۔ براہ کرم اپنی رسید چیک کریں یا کاؤنٹر سے رابطہ کریں۔',
    securityNote: 'محفوظ خفیہ ٹریکنگ۔ کوئی ذاتی معلومات ظاہر نہیں کی جاتیں۔',
    branchDisconnectedTitle: 'برانچ کا رابطہ منقطع ہے',
    branchDisconnectedBody: 'مقامی برانچ کا سرور اس وقت کلاؤڈ سے منسلک نہیں ہے۔ آخری مطابقت شدہ ریکارڈ دکھایا جا رہا ہے ({time})۔ نئے ٹکٹ یا کالز دوبارہ رابطہ بحال ہونے پر ظاہر ہوں گی۔',
    lastBranchSync: 'برانچ سے آخری رابطہ:',
    syncAwaiting: 'رابطے کا انتظار',
  },
};

export function PublicQueueTrack({ initialToken }: PublicQueueTrackProps) {
  const [token, setToken] = useState<string>(() => {
    if (initialToken) return initialToken;
    const path = window.location.pathname || '';
    if (path.startsWith('/track/')) {
      const pathTok = decodeURIComponent(path.slice('/track/'.length)).trim();
      if (pathTok) return pathTok;
    }
    const hash = window.location.hash || '';
    if (hash.startsWith('#/track/')) {
      const hashTok = decodeURIComponent(hash.slice('#/track/'.length).split('?')[0]).trim();
      if (hashTok) return hashTok;
    }
    const urlParams = new URLSearchParams(window.location.search);
    const qToken = urlParams.get('token') || urlParams.get('t');
    if (qToken) return qToken;
    const hashParams = new URLSearchParams(hash.includes('?') ? hash.split('?')[1] : '');
    return hashParams.get('token') || hashParams.get('t') || '';
  });

  const [inputToken, setInputToken] = useState(token);
  const [lang, setLang] = useState<Lang>('en');
  const [data, setData] = useState<PublicQueueTrackingData | null>(null);
  const [loading, setLoading] = useState(false);
  const [lastRefreshed, setLastRefreshed] = useState<Date | null>(null);

  // Feedback state
  const [feedbackRating, setFeedbackRating] = useState<number>(5);
  const [feedbackCategory, setFeedbackCategory] = useState<string>('overall_experience');
  const [feedbackComment, setFeedbackComment] = useState<string>('');
  const [feedbackPiiError, setFeedbackPiiError] = useState<string>('');
  const [feedbackSubmitting, setFeedbackSubmitting] = useState(false);
  const [feedbackSubmitted, setFeedbackSubmitted] = useState(false);
  const [feedbackMessage, setFeedbackMessage] = useState<string>('');

  const t = DICT[lang];

  const loadTicket = useCallback(
    async (tokToLoad: string) => {
      const trimmed = tokToLoad.trim();
      if (!trimmed) {
        setData(null);
        return;
      }
      setLoading(true);
      try {
        const res = await fetchPublicQueueStatus(trimmed);
        setData(res);
        setLastRefreshed(new Date());
      } catch (err) {
        console.error('Failed to load queue status:', err);
        setData({
          found: false,
          valid: false,
          ticket_number: null,
          branch_name: null,
          branch_code: null,
          department_name: null,
          status: null,
          counter_number: null,
          counter_name: null,
          current_serving_ticket: null,
          queue_position: null,
          waiting_count: null,
          called_at: null,
          served_at: null,
          completed_at: null,
          last_updated_at: null,
          estimated_wait_minutes: null,
          is_cloud_cached: false,
          message: 'Network error communicating with queue gateway',
        });
      } finally {
        setLoading(false);
      }
    },
    []
  );

  useEffect(() => {
    if (token) {
      loadTicket(token);
    }
  }, [token, loadTicket]);

  // Periodic auto-refresh every 15 seconds
  useEffect(() => {
    if (!token || !data?.valid) return;
    if (data.status === 'completed' || data.status === 'cancelled') return;

    const interval = setInterval(() => {
      loadTicket(token);
    }, 15000);

    return () => clearInterval(interval);
  }, [token, data?.valid, data?.status, loadTicket]);

  function handleTrackSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (inputToken.trim()) {
      setToken(inputToken.trim());
      setFeedbackSubmitted(false);
      setFeedbackMessage('');
      loadTicket(inputToken.trim());
    }
  }

  function handleCommentChange(text: string) {
    setFeedbackComment(text);
    // PII Check for Pakistan phone numbers or CNIC
    const phoneRegex = /(?:\+?92|0)[0-9]{2,3}[- ]?[0-9]{7}/;
    const cnicRegex = /[0-9]{5}-[0-9]{7}-[0-9]/;
    const emailRegex = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/;

    if (phoneRegex.test(text) || cnicRegex.test(text) || emailRegex.test(text)) {
      setFeedbackPiiError(t.piiWarning);
    } else {
      setFeedbackPiiError('');
    }
  }

  async function handleFeedbackSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!token) return;
    if (feedbackPiiError) return;

    setFeedbackSubmitting(true);
    try {
      const res = await submitPublicFeedback({
        token,
        rating: feedbackRating,
        category: feedbackCategory,
        comment: feedbackComment.trim() || undefined,
        clientPlatform: 'mobile_web',
      });

      if (res.success) {
        setFeedbackSubmitted(true);
        setFeedbackMessage(t.feedbackSuccess);
      } else {
        setFeedbackMessage(res.message || 'Submission failed. Please try again.');
      }
    } catch (err) {
      setFeedbackMessage('Failed to submit feedback. Check your network connection.');
    } finally {
      setFeedbackSubmitting(false);
    }
  }

  const getStatusText = (status?: string | null) => {
    switch (status) {
      case 'waiting':
        return t.waiting;
      case 'serving':
        return t.serving;
      case 'completed':
        return t.completed;
      case 'skipped':
        return t.skipped;
      case 'held':
        return t.held;
      case 'cancelled':
        return t.cancelled;
      default:
        return t.unknownStatus;
    }
  };

  const getStatusClass = (status?: string | null) => {
    switch (status) {
      case 'serving':
        return 'status-badge-serving';
      case 'waiting':
        return 'status-badge-waiting';
      case 'completed':
        return 'status-badge-completed';
      case 'held':
        return 'status-badge-held';
      default:
        return 'status-badge-muted';
    }
  };

  const isRtl = lang === 'ur';

  return (
    <div className={`public-track-page ${isRtl ? 'rtl-layout' : 'ltr-layout'}`} dir={isRtl ? 'rtl' : 'ltr'}>
      {/* Top Navbar */}
      <header className="public-track-header">
        <div className="header-brand">
          <div className="brand-icon-box">
            <ShieldCheck size={22} className="text-white" />
          </div>
          <div>
            <h1 className="header-brand-title">{t.appTitle}</h1>
            <p className="header-brand-sub">{t.orgName}</p>
          </div>
        </div>

        <div className="header-actions">
          <button
            type="button"
            className="lang-toggle-btn"
            onClick={() => setLang(lang === 'en' ? 'ur' : 'en')}
            title="Toggle English / اردو"
          >
            <Languages size={15} />
            <span>{lang === 'en' ? 'اردو' : 'English'}</span>
          </button>
        </div>
      </header>

      <main className="public-track-content">
        {/* Token Search Bar (shown when no token or user wants to enter one) */}
        {(!token || !data?.valid) && (
          <section className="track-card search-card">
            <h2 className="search-title">{t.tokenInputLabel}</h2>
            <form onSubmit={handleTrackSubmit} className="track-form">
              <input
                type="text"
                value={inputToken}
                onChange={(e) => setInputToken(e.target.value)}
                placeholder={t.tokenPlaceholder}
                className="track-input"
                autoComplete="off"
                spellCheck="false"
              />
              <button type="submit" className="track-submit-btn" disabled={loading || !inputToken.trim()}>
                {loading ? <RefreshCw size={16} className="spin" /> : t.trackBtn}
              </button>
            </form>
          </section>
        )}

        {/* Invalid Token Alert */}
        {token && data && !data.valid && (
          <section className="track-card error-card">
            <div className="error-icon-wrap">
              <AlertTriangle size={32} />
            </div>
            <h3>{t.invalidToken}</h3>
            <p className="error-detail">{data.message || t.invalidTokenDetail}</p>
            <button
              type="button"
              className="retry-btn"
              onClick={() => {
                setToken('');
                setInputToken('');
                setData(null);
              }}
            >
              Enter Another Token
            </button>
          </section>
        )}

        {/* Valid Ticket Display */}
        {data && data.valid && (
          <div className="live-ticket-container">
            {/* Main Ticket Hero Card */}
            <section className="track-card ticket-hero-card">
              <div className="card-top-bar">
                <span className="live-status-pill">
                  <span className="live-pulse-dot" />
                  {t.autoRefreshBadge}
                </span>

                <button
                  type="button"
                  className="refresh-icon-btn"
                  onClick={() => loadTicket(token)}
                  disabled={loading}
                  title={t.refreshNow}
                >
                  <RefreshCw size={15} className={loading ? 'spin' : ''} />
                  <span>{t.refreshNow}</span>
                </button>
              </div>

              {/* Stale-Data Disconnected Branch Warning */}
              {data.branch_is_connected === false && (
                <div
                  className="stale-sync-warning-banner"
                  style={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: 12,
                    padding: '14px 16px',
                    borderRadius: 10,
                    background: 'var(--amber-bg)',
                    border: '1px solid var(--amber-border)',
                    color: 'var(--amber-text)',
                    marginBottom: 16,
                    fontSize: 13,
                    lineHeight: 1.5,
                  }}
                >
                  <AlertTriangle size={20} style={{ color: '#d97706', flexShrink: 0, marginTop: 2 }} />
                  <div>
                    <strong style={{ display: 'block', color: '#92400e', marginBottom: 2 }}>
                      {t.branchDisconnectedTitle}
                    </strong>
                    <span>
                      {t.branchDisconnectedBody.replace(
                        '{time}',
                        data.last_sync_at ? new Date(data.last_sync_at).toLocaleTimeString() : 'offline'
                      )}
                    </span>
                  </div>
                </div>
              )}

              <div className="ticket-center-badge">
                <span className="ticket-label-eyebrow">{t.yourTicket}</span>
                <div className="ticket-big-number">{data.ticket_number}</div>
                <div className={`ticket-status-pill ${getStatusClass(data.status)}`}>
                  {getStatusText(data.status)}
                  {data.status === 'serving' && data.counter_number ? ` · Counter ${data.counter_number}` : ''}
                </div>
              </div>

              {/* Department & Branch details */}
              <div className="ticket-meta-grid">
                <div className="meta-box">
                  <Building2 size={16} className="meta-icon" />
                  <div>
                    <span className="meta-label">{t.branch}</span>
                    <strong className="meta-val">{data.branch_name || data.branch_code || 'IBCC'}</strong>
                  </div>
                </div>

                <div className="meta-box">
                  <ShieldCheck size={16} className="meta-icon" />
                  <div>
                    <span className="meta-label">{t.department}</span>
                    <strong className="meta-val">{data.department_name || 'General Verification'}</strong>
                  </div>
                </div>
              </div>

              {/* Honest Synchronization Timestamp */}
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  padding: '10px 14px',
                  borderRadius: 8,
                  background: 'var(--bg-subtle)',
                  border: '1px solid var(--border-light)',
                  fontSize: 12,
                  color: 'var(--text-muted)',
                  marginBottom: 16,
                }}
              >
                <Clock3 size={14} style={{ color: 'var(--accent-primary)' }} />
                <span>
                  {t.lastBranchSync}{' '}
                  <strong style={{ color: 'var(--navy-900)', fontFamily: 'var(--mono)' }}>
                    {data.last_sync_at ? new Date(data.last_sync_at).toLocaleString() : t.syncAwaiting}
                  </strong>
                </span>
              </div>

              {/* Queue Position and Serving Stats */}
              <div className="queue-live-stats">
                <div className="stat-card-inner highlight-stat">
                  <Users size={22} className="stat-hero-icon" />
                  <div>
                    <span className="stat-eyebrow">{t.queuePos}</span>
                    <div className="stat-value">
                      {data.status === 'serving' ? (
                        <span className="text-green-serving">NOW SERVING</span>
                      ) : data.queue_position !== null && data.queue_position > 0 ? (
                        <span>
                          {data.queue_position}{' '}
                          <small className="stat-unit">({data.waiting_count ?? (data.queue_position - 1)} {t.aheadCount})</small>
                        </span>
                      ) : (
                        <span>—</span>
                      )}
                    </div>
                  </div>
                </div>

                <div className="stat-card-inner">
                  <Radio size={22} className="stat-hero-icon text-blue" />
                  <div>
                    <span className="stat-eyebrow">{t.servingTicket}</span>
                    <div className="stat-value">
                      {data.current_serving_ticket ? data.current_serving_ticket : '—'}
                    </div>
                  </div>
                </div>

                <div className="stat-card-inner">
                  <Clock3 size={22} className="stat-hero-icon text-amber" />
                  <div>
                    <span className="stat-eyebrow">{t.estWait}</span>
                    <div className="stat-value">
                      {data.status === 'serving' ? (
                        'At Counter'
                      ) : data.estimated_wait_minutes !== null ? (
                        `~${data.estimated_wait_minutes} ${t.mins}`
                      ) : (
                        t.calcWait
                      )}
                    </div>
                  </div>
                </div>
              </div>

              {/* Cached Cloud State Notice */}
              {data.is_cloud_cached && (
                <div className="cloud-snapshot-banner">
                  <HelpCircle size={15} />
                  <span>{t.cloudSnapshot}</span>
                </div>
              )}

              {/* Timestamp footer */}
              <div className="ticket-footer-time">
                <span>
                  {t.lastUpdate}: {lastRefreshed ? lastRefreshed.toLocaleTimeString() : 'Just now'}
                </span>
              </div>
            </section>

            {/* Citizen Feedback Form (Accessible for all active tickets, highlighted when serving or completed) */}
            <section className="track-card feedback-card">
              <div className="feedback-card-header">
                <h3>{t.feedbackTitle}</h3>
                <p>{t.feedbackSubtitle}</p>
              </div>

              {feedbackSubmitted ? (
                <div className="feedback-success-box">
                  <CheckCircle2 size={36} className="text-green" />
                  <h4>{t.feedbackSuccess}</h4>
                  <p className="success-sub">Reference ID: {data.ticket_number}</p>
                </div>
              ) : (
                <form onSubmit={handleFeedbackSubmit} className="feedback-form">
                  {/* Star Rating Selector */}
                  <div className="star-rating-row">
                    {[1, 2, 3, 4, 5].map((starVal) => {
                      const isActive = starVal <= feedbackRating;
                      return (
                        <button
                          key={starVal}
                          type="button"
                          className={`star-btn ${isActive ? 'active' : ''}`}
                          onClick={() => setFeedbackRating(starVal)}
                          title={`${starVal} Star`}
                        >
                          <Star size={32} fill={isActive ? '#f59e0b' : 'none'} stroke={isActive ? '#f59e0b' : '#94a3b8'} />
                        </button>
                      );
                    })}
                  </div>

                  <div className="star-rating-label">
                    {feedbackRating === 1 && t.star1}
                    {feedbackRating === 2 && t.star2}
                    {feedbackRating === 3 && t.star3}
                    {feedbackRating === 4 && t.star4}
                    {feedbackRating === 5 && t.star5}
                  </div>

                  {/* Category Selector */}
                  <div className="feedback-field-group">
                    <label className="field-label">{t.categoryLabel}</label>
                    <div className="category-chips">
                      {[
                        { key: 'overall_experience', label: t.catOverall },
                        { key: 'service_quality', label: t.catQuality },
                        { key: 'waiting_time', label: t.catWait },
                        { key: 'staff_behavior', label: t.catStaff },
                        { key: 'facilities', label: t.catFacility },
                      ].map((cat) => (
                        <button
                          key={cat.key}
                          type="button"
                          className={`chip-btn ${feedbackCategory === cat.key ? 'selected' : ''}`}
                          onClick={() => setFeedbackCategory(cat.key)}
                        >
                          {feedbackCategory === cat.key && <Check size={13} />}
                          <span>{cat.label}</span>
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Optional Remarks with PII Sanitization Notice */}
                  <div className="feedback-field-group">
                    <label className="field-label">{t.commentLabel}</label>
                    <textarea
                      value={feedbackComment}
                      onChange={(e) => handleCommentChange(e.target.value)}
                      placeholder={t.commentPlaceholder}
                      rows={3}
                      className={`feedback-textarea ${feedbackPiiError ? 'border-red' : ''}`}
                      maxLength={500}
                    />
                    {feedbackPiiError && (
                      <p className="pii-error-msg">
                        <AlertTriangle size={13} />
                        {feedbackPiiError}
                      </p>
                    )}
                  </div>

                  {feedbackMessage && !feedbackSubmitted && (
                    <div className="feedback-error-banner">
                      <AlertTriangle size={14} />
                      <span>{feedbackMessage}</span>
                    </div>
                  )}

                  <button
                    type="submit"
                    className="submit-feedback-btn"
                    disabled={feedbackSubmitting || Boolean(feedbackPiiError)}
                  >
                    {feedbackSubmitting ? (
                      <RefreshCw size={16} className="spin" />
                    ) : (
                      <>
                        <Send size={15} />
                        <span>{t.submitFeedback}</span>
                      </>
                    )}
                  </button>
                </form>
              )}
            </section>
          </div>
        )}

        <footer className="public-track-footer">
          <p>{t.securityNote}</p>
        </footer>
      </main>
    </div>
  );
}
