import { useEffect, useState } from 'react';
import { AlertTriangle, Home } from 'lucide-react';
import { isPublicApiConfigured } from './api';
import { PublicShell } from './components/PublicShell';
import { PUBLIC_DICT } from './i18n';
import { PublicFeedbackPage } from './pages/PublicFeedbackPage';
import { PublicHomePage } from './pages/PublicHomePage';
import { PublicQueueTrackPage } from './pages/PublicQueueTrackPage';
import { navigatePublic, parsePublicLocation } from './router';
import type { PublicLang, PublicRoute } from './types';
import './public.css';

const PUBLIC_SERVICES_URL = (import.meta.env.VITE_PUBLIC_SERVICES_URL ?? '').trim().replace(/\/+$/, '');

interface PublicAppProps {
  /** When embedded as a legacy QR fallback on the admin host, hide Home link to admin root */
  standaloneMode?: boolean;
}

function readCurrentRoute(): PublicRoute {
  if (typeof window === 'undefined') return { kind: 'home' };
  const parsed = parsePublicLocation(
    window.location.pathname,
    window.location.search,
    window.location.hash,
  );
  return parsed.route;
}

export function PublicApp({ standaloneMode = true }: PublicAppProps) {
  const [lang, setLang] = useState<PublicLang>('en');
  const [route, setRoute] = useState<PublicRoute>(readCurrentRoute);

  useEffect(() => {
    function syncLocation() {
      const parsed = parsePublicLocation(
        window.location.pathname,
        window.location.search,
        window.location.hash,
      );
      if (standaloneMode && parsed.canonicalPath) {
        window.history.replaceState({}, '', parsed.canonicalPath);
      }
      setRoute(parsed.route);
    }

    syncLocation();
    window.addEventListener('popstate', syncLocation);
    window.addEventListener('hashchange', syncLocation);
    return () => {
      window.removeEventListener('popstate', syncLocation);
      window.removeEventListener('hashchange', syncLocation);
    };
  }, [standaloneMode]);

  const t = PUBLIC_DICT[lang];

  function handleGoHome() {
    if (!standaloneMode) {
      if (PUBLIC_SERVICES_URL && typeof window !== 'undefined') {
        window.location.assign(`${PUBLIC_SERVICES_URL}/`);
      } else {
        navigatePublic('/track');
      }
      return;
    }
    navigatePublic('/');
  }

  function handleNavigateToken(nextToken: string) {
    const clean = nextToken.trim();
    navigatePublic(clean ? `/track/${encodeURIComponent(clean)}` : '/track');
  }

  function handleGoFeedback(branchCode?: string | null) {
    const qs = branchCode ? `?b=${encodeURIComponent(branchCode)}` : '';
    navigatePublic(`/feedback${qs}`);
  }

  return (
    <PublicShell
      lang={lang}
      onToggleLang={() => setLang((prev) => (prev === 'en' ? 'ur' : 'en'))}
      showHomeLink={standaloneMode && route.kind !== 'home'}
      onGoHome={handleGoHome}
    >
      {!isPublicApiConfigured ? (
        <section className="pub-card pub-error-card">
          <div className="pub-error-badge">
            <AlertTriangle size={28} />
          </div>
          <h2>{t.notConfiguredTitle}</h2>
          <p className="pub-muted">{t.notConfiguredBody}</p>
        </section>
      ) : route.kind === 'home' && standaloneMode ? (
        <PublicHomePage
          lang={lang}
          onSelectTrack={() => navigatePublic('/track')}
          onSelectFeedback={() => navigatePublic('/feedback')}
        />
      ) : route.kind === 'track' || (route.kind === 'home' && !standaloneMode) ? (
        <PublicQueueTrackPage
          lang={lang}
          token={route.kind === 'track' ? route.token : ''}
          onNavigateToken={handleNavigateToken}
          onGoFeedback={handleGoFeedback}
        />
      ) : route.kind === 'feedback' ? (
        <PublicFeedbackPage
          lang={lang}
          initialBranchRef={route.branchRef}
          initialQuestionnaireCode={route.questionnaireCode}
          initialTicketNumber={route.ticketNumber}
          initialToken={route.token}
          allowHomeReturn={standaloneMode}
          onGoHome={handleGoHome}
        />
      ) : (
        <section className="pub-card pub-error-card">
          <div className="pub-error-badge">
            <AlertTriangle size={28} />
          </div>
          <h2>{t.notFoundTitle}</h2>
          <p className="pub-muted">{t.notFoundBody}</p>
          {standaloneMode ? (
            <button type="button" className="pub-btn pub-btn-primary" onClick={handleGoHome}>
              <Home size={16} />
              <span>{t.backHomeBtn}</span>
            </button>
          ) : (
            <button type="button" className="pub-btn pub-btn-primary" onClick={() => navigatePublic('/track')}>
              <span>{t.homeTrackCta}</span>
            </button>
          )}
        </section>
      )}
    </PublicShell>
  );
}

export default PublicApp;
