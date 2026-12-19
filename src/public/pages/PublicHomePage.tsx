import { ArrowRight, MessageSquareHeart, QrCode, ShieldCheck } from 'lucide-react';
import ibccLogo from '../../assets/ibcc-logo.png';
import { PUBLIC_DICT } from '../i18n';
import type { PublicLang } from '../types';

interface PublicHomePageProps {
  lang: PublicLang;
  onSelectTrack: () => void;
  onSelectFeedback: () => void;
}

export function PublicHomePage({
  lang,
  onSelectTrack,
  onSelectFeedback,
}: PublicHomePageProps) {
  const t = PUBLIC_DICT[lang];

  return (
    <div className="pub-home">
      <section className="pub-hero">
        <img className="pub-hero-logo" src={ibccLogo} alt={t.logoAlt} width={84} height={84} />
        <p className="pub-hero-org">{t.brandTitle} ({t.brandShort})</p>
        <span className="pub-eyebrow">{t.homeEyebrow}</span>
        <h1>{t.homeHeading}</h1>
        <p className="pub-hero-sub">{t.homeSubheading}</p>
      </section>

      <section className="pub-home-grid" aria-label="Public services">
        <button type="button" className="pub-option-card pub-option-track" onClick={onSelectTrack}>
          <div className="pub-option-icon pub-icon-teal">
            <QrCode size={28} />
          </div>
          <div className="pub-option-body">
            <h2>{t.homeTrackTitle}</h2>
            <p>{t.homeTrackDesc}</p>
          </div>
          <div className="pub-option-cta">
            <span>{t.homeTrackCta}</span>
            <ArrowRight size={17} className="pub-arrow-icon" />
          </div>
        </button>

        <button type="button" className="pub-option-card pub-option-feedback" onClick={onSelectFeedback}>
          <div className="pub-option-icon pub-icon-sky">
            <MessageSquareHeart size={28} />
          </div>
          <div className="pub-option-body">
            <h2>{t.homeFeedbackTitle}</h2>
            <p>{t.homeFeedbackDesc}</p>
          </div>
          <div className="pub-option-cta">
            <span>{t.homeFeedbackCta}</span>
            <ArrowRight size={17} className="pub-arrow-icon" />
          </div>
        </button>
      </section>

      <div className="pub-privacy-strip">
        <ShieldCheck size={17} />
        <span>{t.homePrivacyNote}</span>
      </div>
    </div>
  );
}
