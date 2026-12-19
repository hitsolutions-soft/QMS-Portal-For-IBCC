import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  Building2,
  Clock3,
  Hash,
  KeyRound,
  Layers,
  ListOrdered,
  MessageSquareHeart,
  QrCode,
  Radio,
  RefreshCw,
  Search,
  UserPlus,
  Users,
} from 'lucide-react';
import {
  fetchActiveBranchesResult,
  fetchPublicQueueTracking,
  fetchPublicQueueTrackingByNumber,
  isValidPublicTicketNumber,
  NETWORK_ERROR_CODE,
} from '../api';
import { PUBLIC_DICT } from '../i18n';
import type { ActiveBranchOption, PublicLang, PublicQueueStatus } from '../types';

interface PublicQueueTrackPageProps {
  lang: PublicLang;
  token: string;
  manualBranchRef?: string;
  manualTicketNumber?: string;
  onNavigateToken: (nextToken: string) => void;
  onNavigateManual: (branchCode: string, ticketNumber: string) => void;
  onGoFeedback: (branchCode?: string | null, ticketNumber?: string | null) => void;
}

const POLL_INTERVAL_MS = 8_000;
/** Slower polling while the connection is failing, so weak networks are not flooded. */
const RETRY_POLL_INTERVAL_MS = 20_000;
const TERMINAL_STATUSES = new Set(['completed', 'cancelled', 'cleared']);

export function PublicQueueTrackPage({
  lang,
  token,
  manualBranchRef = '',
  manualTicketNumber = '',
  onNavigateToken,
  onNavigateManual,
  onGoFeedback,
}: PublicQueueTrackPageProps) {
  const t = PUBLIC_DICT[lang];

  const [branches, setBranches] = useState<ActiveBranchOption[]>([]);
  const [loadingBranches, setLoadingBranches] = useState(false);
  const [branchLoadError, setBranchLoadError] = useState('');
  const [selectedBranchCode, setSelectedBranchCode] = useState(manualBranchRef);
  const [ticketInput, setTicketInput] = useState(manualTicketNumber);
  const [inputToken, setInputToken] = useState(token);
  const [lookupMode, setLookupMode] = useState<'manual' | 'token'>('manual');
  const [lookupError, setLookupError] = useState('');

  const [data, setData] = useState<PublicQueueStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [lastRefreshed, setLastRefreshed] = useState<Date | null>(null);
  const [connectionLost, setConnectionLost] = useState(false);
  const requestInFlight = useRef(false);
  const [tabVisible, setTabVisible] = useState(
    typeof document === 'undefined' ? true : document.visibilityState === 'visible',
  );

  const isDirectTokenView = Boolean(token);
  const isManualResultView = !token && Boolean(manualTicketNumber);
  const isResultView = isDirectTokenView || isManualResultView;

  useEffect(() => {
    setInputToken(token);
  }, [token]);

  useEffect(() => {
    if (manualBranchRef) {
      setSelectedBranchCode(manualBranchRef);
    }
    setTicketInput(manualTicketNumber);
  }, [manualBranchRef, manualTicketNumber]);

  // Dynamically discover active registered branches for the manual lookup form
  useEffect(() => {
    if (token) return;
    let active = true;
    setLoadingBranches(true);
    setBranchLoadError('');

    void fetchActiveBranchesResult()
      .then((res) => {
        if (!active) return;
        setBranches(res.branches);
        if (res.error) {
          setBranchLoadError(res.error);
        } else if (res.branches.length === 0) {
          setBranchLoadError(t.noBranchesError);
        } else if (res.branches.length === 1 && !manualBranchRef) {
          setSelectedBranchCode(res.branches[0].branch_code);
        }
      })
      .finally(() => {
        if (active) setLoadingBranches(false);
      });

    return () => {
      active = false;
    };
  }, [token, manualBranchRef, t.noBranchesError]);

  // A failed connection keeps the last ticket on screen (with a notice) instead of an error page.
  const applyResult = useCallback((result: PublicQueueStatus) => {
    const offline = result.code === NETWORK_ERROR_CODE;
    setConnectionLost(offline);
    setData((prev) => (offline && prev?.found ? prev : result));
    if (!offline) setLastRefreshed(new Date());
  }, []);

  const loadByToken = useCallback(async (tok: string, silent = false) => {
    const clean = tok.trim();
    if (!clean) {
      setData(null);
      return;
    }
    if (silent && requestInFlight.current) return;
    requestInFlight.current = true;
    if (!silent) setLoading(true);
    try {
      applyResult(await fetchPublicQueueTracking(clean));
    } finally {
      requestInFlight.current = false;
      if (!silent) setLoading(false);
    }
  }, [applyResult]);

  const loadByNumber = useCallback(
    async (branchRef: string, ticketNum: string, silent = false) => {
      const cleanTicket = ticketNum.trim();
      if (!cleanTicket) {
        setData(null);
        return;
      }
      if (silent && requestInFlight.current) return;
      requestInFlight.current = true;
      if (!silent) setLoading(true);
      try {
        applyResult(await fetchPublicQueueTrackingByNumber(branchRef, cleanTicket));
      } finally {
        requestInFlight.current = false;
        if (!silent) setLoading(false);
      }
    },
    [applyResult],
  );

  useEffect(() => {
    if (token) {
      void loadByToken(token, false);
    } else if (manualTicketNumber) {
      void loadByNumber(manualBranchRef, manualTicketNumber, false);
    } else {
      setData(null);
    }
  }, [token, manualBranchRef, manualTicketNumber, loadByToken, loadByNumber]);

  const refreshActiveTicket = useCallback(
    (silent: boolean) => {
      if (token) {
        void loadByToken(token, silent);
      } else if (manualTicketNumber) {
        void loadByNumber(manualBranchRef, manualTicketNumber, silent);
      }
    },
    [token, manualBranchRef, manualTicketNumber, loadByToken, loadByNumber],
  );

  // Track tab visibility for rate-limit-friendly near-real-time updates
  useEffect(() => {
    function handleVisibility() {
      const visible = document.visibilityState === 'visible';
      setTabVisible(visible);
      if (visible && isResultView && data?.found && !TERMINAL_STATUSES.has(data.status || '')) {
        refreshActiveTicket(true);
      }
    }
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, [isResultView, data?.found, data?.status, refreshActiveTicket]);

  // Near-real-time adaptive polling (every 8s while visible & active)
  useEffect(() => {
    if (!isResultView || !data?.found || !tabVisible) return;
    if (TERMINAL_STATUSES.has(data.status || '')) return;

    const timer = window.setInterval(() => {
      refreshActiveTicket(true);
    }, connectionLost ? RETRY_POLL_INTERVAL_MS : POLL_INTERVAL_MS);

    return () => window.clearInterval(timer);
  }, [isResultView, data?.found, data?.status, tabVisible, connectionLost, refreshActiveTicket]);

  // Refresh as soon as the phone gets its connection back
  useEffect(() => {
    if (!isResultView) return;
    const handleOnline = () => refreshActiveTicket(true);
    window.addEventListener('online', handleOnline);
    return () => window.removeEventListener('online', handleOnline);
  }, [isResultView, refreshActiveTicket]);

  function handleManualSubmit(e: FormEvent) {
    e.preventDefault();
    setLookupError('');

    const effectiveBranch =
      selectedBranchCode.trim() || (branches.length === 1 ? branches[0].branch_code : '');
    if (branches.length > 1 && !effectiveBranch) {
      setLookupError(t.manualValidationBranch);
      return;
    }
    if (branches.length > 0 && !effectiveBranch) {
      setLookupError(t.manualValidationBranch);
      return;
    }

    const cleanTicket = ticketInput.trim().toUpperCase();
    if (!isValidPublicTicketNumber(cleanTicket)) {
      setLookupError(t.manualValidationTicket);
      return;
    }

    onNavigateManual(effectiveBranch, cleanTicket);
  }

  function handleTokenSubmit(e: FormEvent) {
    e.preventDefault();
    setLookupError('');
    const cleaned = inputToken.trim();
    if (!cleaned) return;
    onNavigateToken(cleaned);
  }

  function handleResetLookup() {
    setLookupError('');
    setInputToken('');
    onNavigateToken('');
  }

  function getStatusLabel(status: string | null): string {
    switch ((status || '').toLowerCase()) {
      case 'waiting':
        return t.statusWaiting;
      case 'called':
        return t.statusCalled;
      case 'serving':
        return t.statusServing;
      case 'held':
        return t.statusHeld;
      case 'completed':
        return t.statusCompleted;
      case 'skipped':
        return t.statusSkipped;
      case 'cancelled':
        return t.statusCancelled;
      case 'cleared':
        return t.statusCleared;
      default:
        return t.statusUnknown;
    }
  }

  function getStatusTone(status: string | null): string {
    switch ((status || '').toLowerCase()) {
      case 'serving':
      case 'called':
        return 'pub-status-active';
      case 'waiting':
        return 'pub-status-waiting';
      case 'completed':
        return 'pub-status-done';
      case 'held':
        return 'pub-status-held';
      default:
        return 'pub-status-muted';
    }
  }

  const isTerminal = TERMINAL_STATUSES.has((data?.status || '').toLowerCase());
  const showCounter =
    (data?.status === 'serving' || data?.status === 'called') &&
    (data?.counter_number !== null || Boolean(data?.counter_name));
  const counterDisplay = data?.counter_number
    ? `${t.counterPrefix} ${data.counter_number}`
    : data?.counter_name || '';

  return (
    <div className="pub-track-wrap">
      {!isResultView && (
        <section className="pub-card pub-lookup-card">
          <div className="pub-lookup-head">
            <div className="pub-option-icon pub-icon-teal">
              <QrCode size={24} />
            </div>
            <div>
              <span className="pub-eyebrow">{t.trackEyebrow}</span>
              <h1>{t.trackTitle}</h1>
              <p className="pub-muted">{t.trackSubtitle}</p>
            </div>
          </div>

          {lookupMode === 'manual' ? (
            <form onSubmit={handleManualSubmit} className="pub-lookup-form" noValidate>
              <div className="pub-field">
                <label htmlFor="pub-track-branch-select" className="pub-field-label">
                  <Building2 size={15} />
                  <span>{t.manualBranchLabel}</span>
                  <span className="pub-tag-req">{t.requiredTag}</span>
                </label>
                {loadingBranches ? (
                  <div className="pub-inline-loading">
                    <RefreshCw size={15} className="pub-spin" />
                    <span>{t.loadingBranches}</span>
                  </div>
                ) : (
                  <select
                    id="pub-track-branch-select"
                    value={selectedBranchCode}
                    onChange={(e) => {
                      setSelectedBranchCode(e.target.value);
                      setLookupError('');
                    }}
                    className="pub-select"
                    required
                    disabled={branches.length === 0}
                  >
                    {branches.length !== 1 && (
                      <option value="">{t.manualBranchPlaceholder}</option>
                    )}
                    {branches.map((b) => (
                      <option key={b.branch_code} value={b.branch_code}>
                        {b.branch_name} ({b.branch_code})
                      </option>
                    ))}
                  </select>
                )}
              </div>

              <div className="pub-field">
                <label htmlFor="pub-manual-ticket-input" className="pub-field-label">
                  <Hash size={15} />
                  <span>{t.manualTicketLabel}</span>
                  <span className="pub-tag-req">{t.requiredTag}</span>
                </label>
                <div className="pub-lookup-row">
                  <input
                    id="pub-manual-ticket-input"
                    type="text"
                    value={ticketInput}
                    onChange={(e) => {
                      setTicketInput(e.target.value);
                      setLookupError('');
                    }}
                    placeholder={t.manualTicketPlaceholder}
                    className="pub-input pub-mono"
                    autoComplete="off"
                    spellCheck={false}
                    maxLength={30}
                  />
                  <button
                    type="submit"
                    className="pub-btn pub-btn-primary"
                    disabled={loading || loadingBranches || branches.length === 0}
                  >
                    {loading ? (
                      <RefreshCw size={16} className="pub-spin" />
                    ) : (
                      <>
                        <Search size={16} />
                        <span>{t.manualLookupBtn}</span>
                      </>
                    )}
                  </button>
                </div>
              </div>

              {(lookupError || branchLoadError) && (
                <div className="pub-form-error" role="alert">
                  <AlertTriangle size={16} />
                  <span>{lookupError || branchLoadError}</span>
                </div>
              )}

              <div className="pub-lookup-mode-switch">
                <button
                  type="button"
                  className="pub-link-btn"
                  onClick={() => {
                    setLookupError('');
                    setLookupMode('token');
                  }}
                >
                  <KeyRound size={13} />
                  <span>{t.useTokenToggle}</span>
                </button>
              </div>
            </form>
          ) : (
            <form onSubmit={handleTokenSubmit} className="pub-lookup-form" noValidate>
              <label htmlFor="pub-token-input" className="pub-field-label">
                {t.tokenLabel}
              </label>
              <div className="pub-lookup-row">
                <input
                  id="pub-token-input"
                  type="text"
                  value={inputToken}
                  onChange={(e) => setInputToken(e.target.value)}
                  placeholder={t.tokenPlaceholder}
                  className="pub-input pub-mono"
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={128}
                />
                <button
                  type="submit"
                  className="pub-btn pub-btn-primary"
                  disabled={loading || !inputToken.trim()}
                >
                  {loading ? <RefreshCw size={16} className="pub-spin" /> : t.trackBtn}
                </button>
              </div>

              <div className="pub-lookup-mode-switch">
                <button
                  type="button"
                  className="pub-link-btn"
                  onClick={() => {
                    setLookupError('');
                    setLookupMode('manual');
                  }}
                >
                  <Search size={13} />
                  <span>{t.useManualToggle}</span>
                </button>
              </div>
            </form>
          )}
        </section>
      )}

      {isResultView && loading && !data && (
        <section className="pub-card pub-loading-card">
          <RefreshCw size={24} className="pub-spin pub-accent-icon" />
          <p>{t.statusUnknown}</p>
        </section>
      )}

      {isResultView && data && !data.found && (
        <section className="pub-card pub-error-card">
          <div className="pub-error-badge">
            <AlertTriangle size={28} />
          </div>
          <h2>{isDirectTokenView ? t.invalidTokenTitle : t.manualNotFoundTitle}</h2>
          <p className="pub-muted">
            {data.error || (isDirectTokenView ? t.invalidTokenDefault : t.manualNotFoundDefault)}
          </p>
          <button
            type="button"
            className="pub-btn pub-btn-secondary"
            onClick={handleResetLookup}
          >
            {t.changeTokenBtn}
          </button>
        </section>
      )}

      {isResultView && data && data.found && (
        <div className="pub-ticket-stack">
          <section className="pub-card pub-ticket-hero">
            <div className="pub-live-bar">
              {connectionLost ? (
                <span className="pub-live-pill pub-live-pill-warn" role="status">
                  <span className="pub-pulse-dot pub-pulse-dot-warn" />
                  {t.connectionRetrying}
                </span>
              ) : (
                <span className={`pub-live-pill ${isTerminal ? 'pub-live-pill-done' : ''}`}>
                  {!isTerminal && <span className="pub-pulse-dot" />}
                  {isTerminal
                    ? t.finalStateNotice
                    : tabVisible
                      ? t.liveUpdating
                      : t.pausedHidden}
                </span>
              )}

              <button
                type="button"
                className="pub-refresh-btn"
                onClick={() => refreshActiveTicket(false)}
                disabled={loading}
              >
                <RefreshCw size={14} className={loading ? 'pub-spin' : ''} />
                <span>{t.refreshNow}</span>
              </button>
            </div>

            <div
              className={`pub-ticket-focal ${
                data.status === 'called' || data.status === 'serving' ? 'pub-ticket-called' : ''
              }`}
            >
              <span className="pub-ticket-eyebrow">{t.yourTicket}</span>
              <div className="pub-ticket-number">{data.ticket_number || '—'}</div>
              <div className={`pub-status-pill ${getStatusTone(data.status)}`}>
                <span>{getStatusLabel(data.status)}</span>
                {showCounter && counterDisplay ? <span> · {counterDisplay}</span> : null}
              </div>
            </div>

            <div className="pub-meta-pair">
              <div className="pub-meta-tile">
                <Building2 size={16} />
                <div>
                  <span>{t.branchLabel}</span>
                  <strong>{data.branch_name || data.branch_code || '—'}</strong>
                </div>
              </div>
              <div className="pub-meta-tile">
                <Layers size={16} />
                <div>
                  <span>{t.departmentLabel}</span>
                  <strong>{data.department_name || '—'}</strong>
                </div>
              </div>
            </div>

            <div className="pub-stats-grid">
              <div className="pub-stat-box pub-stat-serving">
                <Radio size={18} />
                <span>{t.currentlyServing}</span>
                <strong className="pub-mono">{data.currently_serving_ticket || '—'}</strong>
              </div>

              <div className="pub-stat-box pub-stat-ahead">
                <Users size={18} />
                <span>{t.ticketsAhead}</span>
                <strong>
                  {data.status === 'serving' || data.status === 'called'
                    ? '0'
                    : data.waiting_ahead !== null
                      ? String(data.waiting_ahead)
                      : '—'}
                </strong>
                {data.status === 'waiting' && data.queue_position && data.queue_position > 0 && (
                  <small>
                    {t.queuePosition}: #{data.queue_position}
                  </small>
                )}
              </div>

              <div className="pub-stat-box pub-stat-behind">
                <UserPlus size={18} />
                <span>{t.ticketsBehind}</span>
                <strong>
                  {data.status === 'waiting' && typeof data.waiting_behind === 'number'
                    ? String(data.waiting_behind)
                    : '—'}
                </strong>
              </div>

              <div className="pub-stat-box pub-stat-wait">
                <Clock3 size={18} />
                <span>{t.estWait}</span>
                <strong>
                  {data.status === 'serving' || data.status === 'called'
                    ? t.atCounter
                    : data.estimated_wait_minutes !== null
                      ? `~${data.estimated_wait_minutes} ${t.mins}`
                      : '—'}
                </strong>
              </div>
            </div>

            {/* Your place: tickets just before and after yours (when the server reports them) */}
            {data.status === 'waiting' && typeof data.waiting_behind === 'number' ? (
            <div className="pub-upcoming-panel">
              <div className="pub-upcoming-head">
                <ListOrdered size={16} />
                <h3>{t.yourPlace}</h3>
              </div>
              <div className="pub-place-strip">
                <div className="pub-place-group">
                  <span className="pub-place-label">{t.beforeYou}</span>
                  {(data.tickets_ahead ?? []).length > 0 ? (
                    <div className="pub-upcoming-list">
                      {(data.waiting_ahead ?? 0) > (data.tickets_ahead ?? []).length && (
                        <span className="pub-place-more">+{(data.waiting_ahead ?? 0) - (data.tickets_ahead ?? []).length}</span>
                      )}
                      {(data.tickets_ahead ?? []).map((num) => (
                        <div key={`a-${num}`} className="pub-upcoming-chip">
                          <strong className="pub-mono">{num}</strong>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="pub-upcoming-empty">{t.noneBefore}</p>
                  )}
                </div>
                <div className="pub-place-group">
                  <span className="pub-place-label">{t.yourTurnBadge}</span>
                  <div className="pub-upcoming-chip pub-upcoming-own">
                    <strong className="pub-mono">{data.ticket_number}</strong>
                    {data.queue_position ? <span className="pub-upcoming-order">#{data.queue_position}</span> : null}
                  </div>
                </div>
                <div className="pub-place-group">
                  <span className="pub-place-label">{t.afterYou}</span>
                  {(data.tickets_behind ?? []).length > 0 ? (
                    <div className="pub-upcoming-list">
                      {(data.tickets_behind ?? []).map((num) => (
                        <div key={`b-${num}`} className="pub-upcoming-chip">
                          <strong className="pub-mono">{num}</strong>
                        </div>
                      ))}
                      {data.waiting_behind > (data.tickets_behind ?? []).length && (
                        <span className="pub-place-more">+{data.waiting_behind - (data.tickets_behind ?? []).length}</span>
                      )}
                    </div>
                  ) : (
                    <p className="pub-upcoming-empty">{t.noneAfter}</p>
                  )}
                </div>
              </div>
            </div>
            ) : (
            <div className="pub-upcoming-panel">
              <div className="pub-upcoming-head">
                <ListOrdered size={16} />
                <h3>{t.upcomingNumbers}</h3>
              </div>
              {data.upcoming_tickets.length > 0 ? (
                <div className="pub-upcoming-list">
                  {data.upcoming_tickets.map((num, idx) => {
                    const isOwn = num === data.ticket_number;
                    return (
                      <div
                        key={`${num}-${idx}`}
                        className={`pub-upcoming-chip ${isOwn ? 'pub-upcoming-own' : ''}`}
                      >
                        <span className="pub-upcoming-order">#{idx + 1}</span>
                        <strong className="pub-mono">{num}</strong>
                        {isOwn && <span className="pub-own-badge">{t.yourTurnBadge}</span>}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <p className="pub-upcoming-empty">{t.noUpcoming}</p>
              )}
            </div>
            )}

            <div className="pub-sync-footer">
              <span>
                {t.lastUpdatedLabel}:{' '}
                <strong className="pub-mono">
                  {data.last_updated_at ? new Date(data.last_updated_at).toLocaleTimeString() : '—'}
                </strong>
              </span>
              <span>
                {t.lastRefreshed}:{' '}
                <strong className="pub-mono">
                  {lastRefreshed ? lastRefreshed.toLocaleTimeString() : '—'}
                </strong>
              </span>
            </div>
          </section>

          <section className="pub-card pub-track-actions-card">
            <button
              type="button"
              className="pub-btn pub-btn-secondary"
              onClick={handleResetLookup}
            >
              <Search size={16} />
              <span>{t.changeTokenBtn}</span>
            </button>
            <button
              type="button"
              className="pub-btn pub-btn-primary"
              onClick={() => onGoFeedback(data.branch_code, data.ticket_number)}
            >
              <MessageSquareHeart size={16} />
              <span>{t.giveFeedbackCta}</span>
            </button>
          </section>
        </div>
      )}
    </div>
  );
}
