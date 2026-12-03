import { AlertTriangle, Check, Star } from 'lucide-react';
import { PUBLIC_DICT, containsSensitivePii, pickLocale } from '../i18n';
import type { PublicLang, QuestionnaireQuestion } from '../types';

export type QuestionAnswerValue = number | boolean | string | string[] | null;

interface QuestionnaireRendererProps {
  questions: QuestionnaireQuestion[];
  lang: PublicLang;
  values: Record<string, QuestionAnswerValue>;
  onChange: (questionKey: string, value: QuestionAnswerValue) => void;
  missingRequiredKeys: Set<string>;
}

const EMOJI_SCALE = [
  { value: 1, glyph: '😞' },
  { value: 2, glyph: '🙁' },
  { value: 3, glyph: '😐' },
  { value: 4, glyph: '🙂' },
  { value: 5, glyph: '😄' },
];

export function QuestionnaireRenderer({
  questions,
  lang,
  values,
  onChange,
  missingRequiredKeys,
}: QuestionnaireRendererProps) {
  const t = PUBLIC_DICT[lang];
  const enabledQuestions = questions
    .filter((q) => q.is_enabled !== false)
    .sort((a, b) => (a.display_order ?? 0) - (b.display_order ?? 0));

  return (
    <div className="pub-q-list">
      {enabledQuestions.map((q) => {
        const label = pickLocale(q.label, lang, q.question_key.replace(/_/g, ' '));
        const helpText = pickLocale(q.help_text, lang, '');
        const currentVal = values[q.question_key] ?? null;
        const isMissing = missingRequiredKeys.has(q.question_key);

        return (
          <div
            key={q.question_key}
            className={`pub-q-card ${isMissing ? 'pub-q-card-error' : ''}`}
          >
            <div className="pub-q-header">
              <label className="pub-q-label">
                <span>{label}</span>
                <span className={q.is_required ? 'pub-tag-req' : 'pub-tag-opt'}>
                  {q.is_required ? t.requiredTag : t.optionalTag}
                </span>
              </label>
              {helpText && <p className="pub-q-help">{helpText}</p>}
            </div>

            {q.question_type === 'emoji' && (
              <div className="pub-emoji-grid" role="radiogroup" aria-label={label}>
                {EMOJI_SCALE.map((item, idx) => {
                  const selected = currentVal === item.value;
                  const caption = t.emojiLabels[idx] || String(item.value);
                  return (
                    <button
                      key={item.value}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className={`pub-emoji-btn ${selected ? 'selected' : ''}`}
                      onClick={() => onChange(q.question_key, item.value)}
                    >
                      <span className="pub-emoji-glyph" aria-hidden="true">
                        {item.glyph}
                      </span>
                      <span className="pub-emoji-caption">{caption}</span>
                    </button>
                  );
                })}
              </div>
            )}

            {q.question_type === 'rating' && (() => {
              const maxStars = Math.min(5, Math.max(3, Number(q.config?.maxStars ?? 5)));
              const selectedNum = typeof currentVal === 'number' ? currentVal : 0;
              return (
                <div className="pub-star-block">
                  <div className="pub-star-row" role="radiogroup" aria-label={label}>
                    {Array.from({ length: maxStars }, (_, i) => i + 1).map((starVal) => {
                      const active = starVal <= selectedNum;
                      return (
                        <button
                          key={starVal}
                          type="button"
                          role="radio"
                          aria-checked={selectedNum === starVal}
                          className={`pub-star-btn ${active ? 'active' : ''}`}
                          onClick={() => onChange(q.question_key, starVal)}
                          title={`${starVal} / ${maxStars}`}
                        >
                          <Star
                            size={30}
                            fill={active ? '#f59e0b' : 'none'}
                            stroke={active ? '#f59e0b' : '#94a3b8'}
                          />
                        </button>
                      );
                    })}
                  </div>
                  {selectedNum > 0 && (
                    <span className="pub-star-caption">
                      {t.emojiLabels[Math.min(selectedNum - 1, t.emojiLabels.length - 1)]} ({selectedNum}/{maxStars})
                    </span>
                  )}
                </div>
              );
            })()}

            {q.question_type === 'numeric_scale' && (() => {
              const min = Number.isFinite(Number(q.config?.min)) ? Number(q.config?.min) : 0;
              const max = Number.isFinite(Number(q.config?.max)) ? Number(q.config?.max) : 10;
              const safeMax = Math.min(min + 10, Math.max(min + 1, max));
              const items: number[] = [];
              for (let n = min; n <= safeMax; n++) items.push(n);
              const minLabel = pickLocale(q.config?.minLabel, lang, '');
              const maxLabel = pickLocale(q.config?.maxLabel, lang, '');
              return (
                <div className="pub-scale-wrap">
                  <div className="pub-scale-row" role="radiogroup" aria-label={label}>
                    {items.map((n) => {
                      const selected = currentVal === n;
                      return (
                        <button
                          key={n}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          className={`pub-scale-btn ${selected ? 'selected' : ''}`}
                          onClick={() => onChange(q.question_key, n)}
                        >
                          {n}
                        </button>
                      );
                    })}
                  </div>
                  {(minLabel || maxLabel) && (
                    <div className="pub-scale-labels">
                      <span>{minLabel}</span>
                      <span>{maxLabel}</span>
                    </div>
                  )}
                </div>
              );
            })()}

            {q.question_type === 'yes_no' && (
              <div className="pub-yesno-row" role="radiogroup" aria-label={label}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={currentVal === true}
                  className={`pub-choice-btn ${currentVal === true ? 'selected' : ''}`}
                  onClick={() => onChange(q.question_key, true)}
                >
                  {currentVal === true && <Check size={15} />}
                  <span>{pickLocale(q.config?.yesLabel, lang, t.yesDefault)}</span>
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={currentVal === false}
                  className={`pub-choice-btn ${currentVal === false ? 'selected' : ''}`}
                  onClick={() => onChange(q.question_key, false)}
                >
                  {currentVal === false && <Check size={15} />}
                  <span>{pickLocale(q.config?.noLabel, lang, t.noDefault)}</span>
                </button>
              </div>
            )}

            {q.question_type === 'multiple_choice' && (
              <div className="pub-chip-grid" role="radiogroup" aria-label={label}>
                {(q.config?.options ?? []).map((opt) => {
                  const selected = currentVal === opt.key;
                  return (
                    <button
                      key={opt.key}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className={`pub-chip-btn ${selected ? 'selected' : ''}`}
                      onClick={() => onChange(q.question_key, opt.key)}
                    >
                      {selected && <Check size={14} />}
                      <span>{pickLocale(opt.labels, lang, opt.key)}</span>
                    </button>
                  );
                })}
              </div>
            )}

            {q.question_type === 'checkbox' && (() => {
              const selectedArr = Array.isArray(currentVal) ? currentVal : [];
              return (
                <div className="pub-chip-grid" role="group" aria-label={label}>
                  {(q.config?.options ?? []).map((opt) => {
                    const selected = selectedArr.includes(opt.key);
                    return (
                      <button
                        key={opt.key}
                        type="button"
                        aria-pressed={selected}
                        className={`pub-chip-btn ${selected ? 'selected' : ''}`}
                        onClick={() => {
                          const next = selected
                            ? selectedArr.filter((k) => k !== opt.key)
                            : [...selectedArr, opt.key];
                          onChange(q.question_key, next);
                        }}
                      >
                        {selected && <Check size={14} />}
                        <span>{pickLocale(opt.labels, lang, opt.key)}</span>
                      </button>
                    );
                  })}
                </div>
              );
            })()}

            {q.question_type === 'free_text' && (() => {
              const textVal = typeof currentVal === 'string' ? currentVal : '';
              const maxLen = Math.min(1000, Math.max(50, Number(q.config?.maxLength ?? 500)));
              const hasPii = containsSensitivePii(textVal);
              const placeholder = pickLocale(q.config?.placeholder, lang, helpText || '');
              return (
                <div className="pub-textarea-wrap">
                  <textarea
                    value={textVal}
                    onChange={(e) => onChange(q.question_key, e.target.value)}
                    placeholder={placeholder}
                    maxLength={maxLen}
                    rows={3}
                    className={`pub-textarea ${hasPii ? 'pub-input-danger' : ''}`}
                  />
                  <div className="pub-textarea-meta">
                    {hasPii ? (
                      <span className="pub-pii-warn">
                        <AlertTriangle size={13} />
                        {t.piiWarning}
                      </span>
                    ) : (
                      <span />
                    )}
                    <span className="pub-char-count">
                      {textVal.length}/{maxLen}
                    </span>
                  </div>
                </div>
              );
            })()}
          </div>
        );
      })}
    </div>
  );
}
