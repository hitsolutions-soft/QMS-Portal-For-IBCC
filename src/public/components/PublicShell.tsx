import { useEffect, useState, type ReactNode } from 'react';
import { Home, Languages, WifiOff } from 'lucide-react';
import ibccLogo from '../../assets/ibcc-logo.png';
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
              <BrandLockup lang={lang} />
            </button>
          ) : (
            <div className="pub-brand-btn" style={{ cursor: 'default' }} aria-label={t.brandTitle}>
              <BrandLockup lang={lang} />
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
        <p className="pub-footer-org">
          <a href={IBCC_ACT_URL} target="_blank" rel="noopener noreferrer">{t.orgFooter}</a>
        </p>
        <p>{t.privacyFooter}</p>
      </footer>
    </div>
  );
}

/** The Inter Boards Coordination Commission Ordinance on Pakistan Code (official source). */
const IBCC_ACT_URL = 'https://pakistancode.gov.pk/english/UY2FqaJw1-apaUY2Fqa-apaUY2Npa5plbw%3D%3D-sg-jjjjjjjjjjjjj';

function BrandLockup({ lang }: { lang: PublicLang }) {
  const t = PUBLIC_DICT[lang];
  return (
    <>
      <img className="pub-brand-logo" src={ibccLogo} alt={t.logoAlt} width={44} height={44} />
      <span className="pub-brand-copy">
        <strong>
          <span className="pub-brand-full">{t.brandTitle} ({t.brandShort})</span>
          <span className="pub-brand-short">{t.brandShort}</span>
        </strong>
        <span>{t.brandSubtitle}</span>
      </span>
    </>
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
