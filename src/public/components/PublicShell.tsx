import { useEffect, useState, type ReactNode } from 'react';
import { Home, Languages, ShieldCheck, WifiOff } from 'lucide-react';
import { PUBLIC_DICT } from '../i18n';
import type { PublicLang } from '../types';

interface PublicShellProps {
  lang: PublicLang;
  onToggleLang: () => void;
  showHomeLink?: boolean;
  onGoHome: () => void;
  children: ReactNode;
}

export function PublicShell({
  lang,
  onToggleLang,
  showHomeLink = true,
  onGoHome,
  children,
}: PublicShellProps) {
  const t = PUBLIC_DICT[lang];
  const isRtl = lang === 'ur';
  const online = useOnlineStatus();

  return (
    <div className={`pub-shell ${isRtl ? 'pub-rtl' : 'pub-ltr'}`} dir={isRtl ? 'rtl' : 'ltr'}>
      <header className="pub-header">
        <div className="pub-header-inner">
          {showHomeLink ? (
            <button
              type="button"
              className="pub-brand-btn"
              onClick={onGoHome}
              aria-label={t.brandTitle}
            >
              <span className="pub-brand-icon" aria-hidden="true">
                <ShieldCheck size={21} />
              </span>
              <span className="pub-brand-copy">
                <strong>{t.brandTitle}</strong>
                <span>{t.brandSubtitle}</span>
              </span>
            </button>
          ) : (
            <div className="pub-brand-btn" style={{ cursor: 'default' }} aria-label={t.brandTitle}>
              <span className="pub-brand-icon" aria-hidden="true">
                <ShieldCheck size={21} />
              </span>
              <span className="pub-brand-copy">
                <strong>{t.brandTitle}</strong>
                <span>{t.brandSubtitle}</span>
              </span>
            </div>
          )}

          <div className="pub-header-actions">
            {showHomeLink && (
              <button type="button" className="pub-nav-pill" onClick={onGoHome} aria-label={t.homeNav}>
                <Home size={16} />
                <span className="pub-nav-label">{t.homeNav}</span>
              </button>
            )}
            <button
              type="button"
              className="pub-lang-btn"
              onClick={onToggleLang}
              aria-label="Switch language"
            >
              <Languages size={15} />
              <span>{t.langSwitch}</span>
            </button>
          </div>
        </div>
      </header>

      {!online && (
        <div className="pub-net-notice" role="status">
          <WifiOff size={16} aria-hidden="true" />
          <span>{t.offlineBanner}</span>
        </div>
      )}

      <main className="pub-main">{children}</main>

      <footer className="pub-footer">
        <p>{t.privacyFooter}</p>
      </footer>
    </div>
  );
}

function useOnlineStatus(): boolean {
  const [online, setOnline] = useState(
    typeof navigator === 'undefined' || typeof navigator.onLine !== 'boolean' ? true : navigator.onLine,
  );
  useEffect(() => {
    const update = () => setOnline(navigator.onLine !== false);
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, []);
  return online;
}
