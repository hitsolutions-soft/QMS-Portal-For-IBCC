import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  Building2,
  Clock3,
  Layers,
  ListOrdered,
  MessageSquareHeart,
  QrCode,
  Radio,
  RefreshCw,
  Users,
} from 'lucide-react';
import { fetchPublicQueueTracking } from '../api';
import { PUBLIC_DICT } from '../i18n';
import type { PublicLang, PublicQueueStatus } from '../types';

interface PublicQueueTrackPageProps {
  lang: PublicLang;
  token: string;
  onNavigateToken: (nextToken: string) => void;
  onGoFeedback: (branchCode?: string | null) => void;
}

const POLL_INTERVAL_MS = 8_000;
const TERMINAL_STATUSES = new Set(['completed', 'cancelled', 'cleared']);

export function PublicQueueTrackPage({
  lang,
  token,
  onNavigateToken,
  onGoFeedback,
}: PublicQueueTrackPageProps) {
  const t = PUBLIC_DICT[lang];
  const [inputToken, setInputToken] = useState(token);
  const [data, setData] = useState<PublicQueueStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [lastRefreshed, setLastRefreshed] = useState<Date | null>(null);
  const [tabVisible, setTabVisible] = useState(
    typeof document === 'undefined' ? true : document.visibilityState === 'visible',
  );

  useEffect(() => {
    setInputToken(token);
  }, [token]);

  const loadTicket = useCallback(async (tok: string, silent = false) => {
    const clean = tok.trim();
    if (!clean) {
      setData(null);
      return;
    }
    if (!silent) setLoading(true);
    try {
      const result = await fetchPublicQueueTracking(clean);
      setData(result);
      setLastRefreshed(new Date());
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (token) {
      void loadTicket(token, false);
    } else {
      setData(null);
    }
  }, [token, loadTicket]);

  // Track tab visibility for responsive, rate-limit-friendly near-real-time updates
  useEffect(() => {
    function handleVisibility() {
      const visible = document.visibilityState === 'visible';
      setTabVisible(visible);
      if (visible && token && data?.found && !TERMINAL_STATUSES.has(data.status || '')) {
        void loadTicket(token, true);
      }
    }
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, [token, data?.found, data?.status, loadTicket]);

  // Near-real-time adaptive polling (every 8s while visible & active)
  useEffect(() => {
    if (!token || !data?.found || !tabVisible) return;
    if (TERMINAL_STATUSES.has(data.status || '')) return;

    const timer = window.setInterval(() => {
      void loadTicket(token, true);
    }, POLL_INTERVAL_MS);

    return () => window.clearInterval(timer);
  }, [token, data?.found, data?.status, tabVisible, loadTicket]);

  function handleLookupSubmit(e: FormEvent) {
    e.preventDefault();
    const cleaned = inputToken.trim();
    if (!cleaned) return;
    onNavigateToken(cleaned);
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
      {!token && (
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

          <form onSubmit={handleLookupSubmit} className="pub-lookup-form">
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
          </form>
        </section>
      )}

      {token && loading && !data && (
        <section className="pub-card pub-loading-card">
          <RefreshCw size={24} className="pub-spin pub-accent-icon" />
          <p>{t.statusUnknown}</p>
        </section>
      )}

      {token && data && !data.found && (
        <section className="pub-card pub-error-card">
          <div className="pub-error-badge">
            <AlertTriangle size={28} />
          </div>
          <h2>{t.invalidTokenTitle}</h2>
          <p className="pub-muted">{data.error || t.invalidTokenDefault}</p>
          <button
            type="button"
            className="pub-btn pub-btn-secondary"
            onClick={() => onNavigateToken('')}
          >
            {t.changeTokenBtn}
          </button>
        </section>
      )}

      {token && data && data.found && (
        <div className="pub-ticket-stack">
          <section className="pub-card pub-ticket-hero">
            <div className="pub-live-bar">
              <span className={`pub-live-pill ${isTerminal ? 'pub-live-pill-done' : ''}`}>
                {!isTerminal && <span className="pub-pulse-dot" />}
                {isTerminal
                  ? t.finalStateNotice
                  : tabVisible
                    ? t.liveUpdating
                    : t.pausedHidden}
              </span>

              <button
                type="button"
                className="pub-refresh-btn"
                onClick={() => void loadTicket(token, false)}
                disabled={loading}
              >
                <RefreshCw size={14} className={loading ? 'pub-spin' : ''} />
                <span>{t.refreshNow}</span>
              </button>
            </div>

            {data.branch_is_connected === false && (
              <div className="pub-offline-banner" role="alert">
                <AlertTriangle size={18} />
                <div>
                  <strong>{t.branchOfflineTitle}</strong>
                  <p>
                    {t.branchOfflineBody.replace(
                      '{time}',
                      data.last_sync_at ? new Date(data.last_sync_at).toLocaleTimeString() : t.syncAwaiting,
                    )}
                  </p>
                </div>
              </div>
            )}

            <div className="pub-ticket-focal">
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

            {/* Upcoming Numbers */}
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

            <div className="pub-sync-footer">
              <span>
                {t.lastBranchSync}:{' '}
                <strong className="pub-mono">
                  {data.last_sync_at ? new Date(data.last_sync_at).toLocaleTimeString() : t.syncAwaiting}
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
              onClick={() => onGoFeedback(data.branch_code)}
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
