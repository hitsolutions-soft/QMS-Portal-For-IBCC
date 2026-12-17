import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  Building2,
  CheckCircle2,
  Hash,
  Home,
  RefreshCw,
  Send,
  X,
} from 'lucide-react';
import {
  fetchActiveBranchesResult,
  fetchBranchFeedbackConfig,
  resolveFeedbackToken,
  submitBranchPublicFeedback,
  validateBranchQueueNumber,
} from '../api';
import {
  QuestionnaireRenderer,
  type QuestionAnswerValue,
} from '../components/QuestionnaireRenderer';
import { PUBLIC_DICT, containsSensitivePii, pickLocale } from '../i18n';
import type {
  ActiveBranchOption,
  FeedbackAnswerInput,
  FeedbackSubmitResponse,
  PublicLang,
  PublicQuestionnaire,
  TicketValidationResponse,
} from '../types';

interface PublicFeedbackPageProps {
  lang: PublicLang;
  initialBranchRef?: string;
  initialQuestionnaireCode?: string;
  initialTicketNumber?: string;
  initialToken?: string;
  allowHomeReturn?: boolean;
  onGoHome: () => void;
}

function generateUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export function PublicFeedbackPage({
  lang,
  initialBranchRef = '',
  initialQuestionnaireCode = '',
  initialTicketNumber = '',
  initialToken = '',
  allowHomeReturn = true,
  onGoHome,
}: PublicFeedbackPageProps) {
  const t = PUBLIC_DICT[lang];

  const [branches, setBranches] = useState<ActiveBranchOption[]>([]);
  const [loadingBranches, setLoadingBranches] = useState(true);
  const [selectedBranchCode, setSelectedBranchCode] = useState('');
  const [questionnaire, setQuestionnaire] = useState<PublicQuestionnaire | null>(null);
  const [loadingQuestionnaire, setLoadingQuestionnaire] = useState(false);

  const [queueNumber, setQueueNumber] = useState(initialTicketNumber);
  const [verifyingQueue, setVerifyingQueue] = useState(false);
  const [queueValidation, setQueueValidation] = useState<TicketValidationResponse | null>(null);
  const [activeToken, setActiveToken] = useState(initialToken);

  const [answers, setAnswers] = useState<Record<string, QuestionAnswerValue>>({});
  const [missingRequired, setMissingRequired] = useState<Set<string>>(new Set());
  const [formError, setFormError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [idempotencyKey, setIdempotencyKey] = useState<string>(() => generateUuid());
  const [confirmation, setConfirmation] = useState<FeedbackSubmitResponse | null>(null);

  // Deduplicates initial config load between Effect 1 and Effect 2 (M-3)
  const loadedConfigKeyRef = useRef<string>('');
  const preserveInitialValidationRef = useRef<boolean>(false);

  // 1. Load active branches (and resolve initialToken or initialBranchRef if provided via QR)
  useEffect(() => {
    let active = true;
    async function init() {
      setLoadingBranches(true);
      setFormError('');
      try {
        if (initialToken) {
          const cfg = await resolveFeedbackToken(initialToken, initialQuestionnaireCode);
          if (!active) return;
          setBranches(cfg.branches || []);
          if (cfg.found && cfg.branch_code) {
            const configKey = `${cfg.branch_code}|${initialQuestionnaireCode}`;
            loadedConfigKeyRef.current = configKey;
            setSelectedBranchCode(cfg.branch_code);
            if (cfg.questionnaire) {
              setQuestionnaire(cfg.questionnaire);
            }
            if (cfg.ticket_number) {
              preserveInitialValidationRef.current = true;
              setQueueNumber(cfg.ticket_number);
              setQueueValidation({
                valid: true,
                ticket_number: cfg.ticket_number,
                department_name: cfg.department_name || undefined,
                message: 'Queue ticket verified.',
              });
            }
            setActiveToken(initialToken);
          } else {
            setActiveToken('');
            if (cfg.error) setFormError(cfg.error);
          }
        } else if (initialBranchRef) {
          const cfg = await fetchBranchFeedbackConfig(initialBranchRef, initialQuestionnaireCode);
          if (!active) return;
          setBranches(cfg.branches || []);
          if (cfg.found && cfg.branch_code) {
            const configKey = `${cfg.branch_code}|${initialQuestionnaireCode}`;
            loadedConfigKeyRef.current = configKey;
            setSelectedBranchCode(cfg.branch_code);
            if (cfg.questionnaire) {
              setQuestionnaire(cfg.questionnaire);
            }
          } else if (cfg.error) {
            setFormError(cfg.error);
          }
        } else {
          const res = await fetchActiveBranchesResult();
          if (!active) return;
          setBranches(res.branches);
          if (res.error) {
            setFormError(res.error);
          } else if (res.branches.length === 0) {
            setFormError(t.noBranchesError);
          } else if (res.branches.length === 1) {
            setSelectedBranchCode(res.branches[0].branch_code);
          }
        }
      } catch {
        if (!active) return;
        setFormError(t.noBranchesError);
      } finally {
        if (active) setLoadingBranches(false);
      }
    }
    void init();
    return () => {
      active = false;
    };
  }, [initialToken, initialBranchRef, initialQuestionnaireCode, t.noBranchesError]);

  // 2. Load branch questionnaire when selectedBranchCode changes (skipping already-loaded initial config)
  useEffect(() => {
    let active = true;
    if (!selectedBranchCode) {
      loadedConfigKeyRef.current = '';
      setQuestionnaire(null);
      setQueueValidation(null);
      return;
    }

    const configKey = `${selectedBranchCode}|${initialQuestionnaireCode}`;
    if (loadedConfigKeyRef.current === configKey) {
      return;
    }

    async function loadQuestionnaire() {
      setLoadingQuestionnaire(true);
      setFormError('');
      try {
        const cfg = await fetchBranchFeedbackConfig(selectedBranchCode, initialQuestionnaireCode);
        if (!active) return;
        if (cfg.found && cfg.questionnaire) {
          loadedConfigKeyRef.current = configKey;
          setQuestionnaire(cfg.questionnaire);
        } else {
          loadedConfigKeyRef.current = '';
          setQuestionnaire(null);
          if (cfg.error) setFormError(cfg.error);
        }
      } catch {
        if (!active) return;
        loadedConfigKeyRef.current = '';
        setQuestionnaire(null);
      } finally {
        if (active) setLoadingQuestionnaire(false);
      }
    }

    void loadQuestionnaire();
    return () => {
      active = false;
    };
  }, [selectedBranchCode, initialQuestionnaireCode]);

  // Re-clear queue validation whenever branch or queue number text changes manually
  useEffect(() => {
    if (preserveInitialValidationRef.current) {
      preserveInitialValidationRef.current = false;
      return;
    }
    setQueueValidation(null);
  }, [selectedBranchCode, queueNumber]);

  const enabledQuestions = useMemo(
    () =>
      (questionnaire?.questions ?? [])
        .filter((q) => q.is_enabled !== false)
        .sort((a, b) => (a.display_order ?? 0) - (b.display_order ?? 0)),
    [questionnaire],
  );

  const hasPiiInAnyText = useMemo(() => {
    return enabledQuestions.some((q) => {
      if (q.question_type !== 'free_text') return false;
      const val = answers[q.question_key];
      return typeof val === 'string' && containsSensitivePii(val);
    });
  }, [enabledQuestions, answers]);

  async function handleVerifyQueueNumber(): Promise<boolean> {
    const trimmed = queueNumber.trim();
    if (!trimmed) {
      setQueueValidation(null);
      return true;
    }
    if (!selectedBranchCode) {
      setFormError(t.validationBranchRequired);
      return false;
    }
    setVerifyingQueue(true);
    try {
      const res = await validateBranchQueueNumber(selectedBranchCode, trimmed);
      setQueueValidation(res);
      return res.valid;
    } finally {
      setVerifyingQueue(false);
    }
  }

  function handleAnswerChange(key: string, value: QuestionAnswerValue) {
    setAnswers((prev) => ({ ...prev, [key]: value }));
    setMissingRequired((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
    setFormError('');
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setFormError('');

    if (!selectedBranchCode) {
      setFormError(t.validationBranchRequired);
      return;
    }

    if (hasPiiInAnyText) {
      setFormError(t.piiWarning);
      return;
    }

    // Validate queue number if required by questionnaire or if user entered one
    const trimmedQueue = queueNumber.trim();
    const requireTicketLink = Boolean(questionnaire?.submission_rules?.requireTicketLink);
    if (requireTicketLink && !trimmedQueue && !activeToken) {
      setFormError(t.validationQueueInvalid);
      return;
    }
    if (trimmedQueue) {
      const isValid = queueValidation?.valid ? true : await handleVerifyQueueNumber();
      if (!isValid) {
        setFormError(t.validationQueueInvalid);
        return;
      }
    }

    // Validate required enabled questions
    const missing = new Set<string>();
    const structuredAnswers: FeedbackAnswerInput[] = [];
    const selectedCategories: string[] = [];
    const freeTextParts: string[] = [];
    let primaryRating: number | null = null;

    for (const q of enabledQuestions) {
      const val = answers[q.question_key];
      let hasValue = false;

      if (q.question_type === 'rating' || q.question_type === 'emoji' || q.question_type === 'numeric_scale') {
        if (typeof val === 'number' && Number.isFinite(val)) {
          hasValue = true;
          structuredAnswers.push({
            question_key: q.question_key,
            question_type: q.question_type,
            numeric_value: val,
          });
          if (q.is_primary_score && (q.question_type === 'rating' || q.question_type === 'emoji')) {
            primaryRating = val;
          }
        }
      } else if (q.question_type === 'yes_no') {
        if (typeof val === 'boolean') {
          hasValue = true;
          structuredAnswers.push({
            question_key: q.question_key,
            question_type: q.question_type,
            boolean_value: val,
          });
        }
      } else if (q.question_type === 'multiple_choice') {
        if (typeof val === 'string' && val.trim()) {
          hasValue = true;
          structuredAnswers.push({
            question_key: q.question_key,
            question_type: q.question_type,
            option_values: [val.trim()],
          });
          selectedCategories.push(val.trim());
        }
      } else if (q.question_type === 'checkbox') {
        if (Array.isArray(val) && val.length > 0) {
          hasValue = true;
          structuredAnswers.push({
            question_key: q.question_key,
            question_type: q.question_type,
            option_values: val,
          });
          selectedCategories.push(...val);
        }
      } else if (q.question_type === 'free_text') {
        if (typeof val === 'string' && val.trim()) {
          hasValue = true;
          structuredAnswers.push({
            question_key: q.question_key,
            question_type: q.question_type,
            text_value: val.trim(),
          });
          freeTextParts.push(val.trim());
        }
      }

      if (q.is_required && !hasValue) {
        missing.add(q.question_key);
      }
    }

    if (missing.size > 0) {
      setMissingRequired(missing);
      setFormError(t.validationRequiredPrefix);
      return;
    }

    if (structuredAnswers.length === 0) {
      setFormError(t.validationEmptyForm);
      return;
    }

    setSubmitting(true);
    try {
      const res = await submitBranchPublicFeedback({
        branchCode: selectedBranchCode,
        ticketNumber: trimmedQueue || undefined,
        token: activeToken || undefined,
        questionnaireCode: questionnaire?.code,
        questionnaireVersion: questionnaire?.version_number,
        language: lang,
        answers: structuredAnswers,
        rating: primaryRating,
        categories: selectedCategories,
        comments: freeTextParts.length > 0 ? freeTextParts.join('; ') : null,
        idempotencyKey,
      });

      if (res.success) {
        setConfirmation(res);
      } else {
        setFormError(res.error || res.message || 'Unable to submit feedback.');
      }
    } finally {
      setSubmitting(false);
    }
  }

  function handleResetForAnother() {
    setConfirmation(null);
    setAnswers({});
    setQueueNumber('');
    setQueueValidation(null);
    setActiveToken('');
    setMissingRequired(new Set());
    setFormError('');
    setIdempotencyKey(generateUuid());
  }

  // Confirmation View
  if (confirmation) {
    const thankYouTitle =
      pickLocale(confirmation.thank_you_text, lang, '') ||
      confirmation.message ||
      t.confirmTitle;

    return (
      <section className="pub-card pub-confirm-card">
        <div className="pub-confirm-icon">
          <CheckCircle2 size={38} />
        </div>
        <h1>{t.confirmTitle}</h1>
        <p className="pub-confirm-msg">{thankYouTitle}</p>

        <dl className="pub-confirm-details">
          {confirmation.reference_code && (
            <div>
              <dt>{t.confirmReference}</dt>
              <dd className="pub-mono">{confirmation.reference_code}</dd>
            </div>
          )}
          <div>
            <dt>{t.confirmBranch}</dt>
            <dd>{confirmation.branch_name || selectedBranchCode}</dd>
          </div>
          <div>
            <dt>{t.confirmQueue}</dt>
            <dd className={confirmation.ticket_number ? 'pub-mono' : ''}>
              {confirmation.ticket_number || t.confirmNoQueue}
            </dd>
          </div>
          {confirmation.submitted_at && (
            <div>
              <dt>{t.confirmTime}</dt>
              <dd className="pub-mono">{new Date(confirmation.submitted_at).toLocaleString()}</dd>
            </div>
          )}
        </dl>

        <div className="pub-confirm-actions">
          {allowHomeReturn && (
            <button type="button" className="pub-btn pub-btn-primary" onClick={onGoHome}>
              <Home size={16} />
              <span>{t.backHomeBtn}</span>
            </button>
          )}
          <button
            type="button"
            className={`pub-btn ${allowHomeReturn ? 'pub-btn-secondary' : 'pub-btn-primary'}`}
            onClick={handleResetForAnother}
          >
            <span>{t.submitAnotherBtn}</span>
          </button>
        </div>
      </section>
    );
  }

  const qTitle = questionnaire ? pickLocale(questionnaire.title, lang, t.feedbackHeading) : t.feedbackHeading;
  const qWelcome = questionnaire
    ? pickLocale(questionnaire.welcome_text, lang, pickLocale(questionnaire.description, lang, t.feedbackSubheading))
    : t.feedbackSubheading;

  return (
    <div className="pub-feedback-wrap">
      <section className="pub-card pub-feedback-header-card">
        <span className="pub-eyebrow">{t.feedbackEyebrow}</span>
        <h1>{qTitle}</h1>
        <p className="pub-muted">{qWelcome}</p>
      </section>

      <form onSubmit={handleSubmit} className="pub-feedback-form" noValidate>
        {/* Branch & Optional Queue Number Card */}
        <section className="pub-card pub-context-card">
          <div className="pub-field">
            <label htmlFor="pub-branch-select" className="pub-field-label">
              <Building2 size={15} />
              <span>{t.branchSelectLabel}</span>
              <span className="pub-tag-req">{t.requiredTag}</span>
            </label>
            {loadingBranches ? (
              <div className="pub-inline-loading">
                <RefreshCw size={15} className="pub-spin" />
                <span>{t.loadingBranches}</span>
              </div>
            ) : (
              <select
                id="pub-branch-select"
                value={selectedBranchCode}
                onChange={(e) => {
                  setSelectedBranchCode(e.target.value);
                  setActiveToken('');
                  setAnswers({});
                  setMissingRequired(new Set());
                  setFormError('');
                }}
                className="pub-select"
                required
              >
                <option value="">{t.branchSelectPlaceholder}</option>
                {branches.map((b) => (
                  <option key={b.branch_code} value={b.branch_code}>
                    {b.branch_name} ({b.branch_code})
                  </option>
                ))}
              </select>
            )}
          </div>

          <div className="pub-field">
            <label htmlFor="pub-queue-input" className="pub-field-label">
              <Hash size={15} />
              <span>{t.queueNumberLabel}</span>
              {questionnaire?.submission_rules?.requireTicketLink ? (
                <span className="pub-tag-req">{t.requiredTag}</span>
              ) : (
                <span className="pub-tag-opt">{t.optionalBadge}</span>
              )}
            </label>

            <div className="pub-queue-input-row">
              <input
                id="pub-queue-input"
                type="text"
                value={queueNumber}
                onChange={(e) => {
                  setQueueNumber(e.target.value);
                  setActiveToken('');
                }}
                onBlur={() => {
                  if (queueNumber.trim() && selectedBranchCode) {
                    void handleVerifyQueueNumber();
                  }
                }}
                placeholder={t.queueNumberPlaceholder}
                className={`pub-input pub-mono ${
                  queueValidation
                    ? queueValidation.valid
                      ? 'pub-input-valid'
                      : 'pub-input-danger'
                    : ''
                }`}
                disabled={!selectedBranchCode}
                maxLength={30}
                autoComplete="off"
              />

              {queueNumber.trim() && (
                <button
                  type="button"
                  className="pub-btn pub-btn-secondary pub-verify-btn"
                  onClick={() => void handleVerifyQueueNumber()}
                  disabled={verifyingQueue || !selectedBranchCode}
                >
                  {verifyingQueue ? t.verifyingBtn : t.verifyBtn}
                </button>
              )}
            </div>

            <p className="pub-field-hint">{t.queueNumberHint}</p>

            {queueValidation && queueValidation.valid && (
              <div className="pub-queue-valid-msg">
                <CheckCircle2 size={15} />
                <span>
                  {t.queueVerifiedPrefix}:{' '}
                  <strong className="pub-mono">{queueValidation.ticket_number}</strong>
                  {queueValidation.department_name ? ` · ${queueValidation.department_name}` : ''}
                </span>
              </div>
            )}

            {queueValidation && !queueValidation.valid && (
              <div className="pub-queue-invalid-msg" role="alert">
                <AlertTriangle size={15} />
                <div className="pub-queue-invalid-copy">
                  <span>{queueValidation.message}</span>
                  <button
                    type="button"
                    className="pub-link-btn"
                    onClick={() => {
                      setQueueNumber('');
                      setQueueValidation(null);
                      setActiveToken('');
                      setFormError('');
                    }}
                  >
                    <X size={13} />
                    <span>{t.clearQueueBtn}</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        </section>

        {/* Dynamic Bilingual Questionnaire */}
        {selectedBranchCode && loadingQuestionnaire && (
          <section className="pub-card pub-loading-card">
            <RefreshCw size={20} className="pub-spin pub-accent-icon" />
            <p>{t.loadingQuestionnaire}</p>
          </section>
        )}

        {formError && (!selectedBranchCode || loadingQuestionnaire || !questionnaire) && (
          <div className="pub-form-error" role="alert">
            <AlertTriangle size={16} />
            <span>{formError}</span>
          </div>
        )}

        {selectedBranchCode && !loadingQuestionnaire && questionnaire && (
          <>
            <QuestionnaireRenderer
              questions={enabledQuestions}
              lang={lang}
              values={answers}
              onChange={handleAnswerChange}
              missingRequiredKeys={missingRequired}
            />

            {formError && (
              <div className="pub-form-error" role="alert">
                <AlertTriangle size={16} />
                <span>{formError}</span>
              </div>
            )}

            <button
              type="submit"
              className="pub-btn pub-btn-primary pub-submit-btn"
              disabled={submitting || hasPiiInAnyText || verifyingQueue}
            >
              {submitting ? (
                <>
                  <RefreshCw size={16} className="pub-spin" />
                  <span>{t.submittingBtn}</span>
                </>
              ) : (
                <>
                  <Send size={16} />
                  <span>{t.submitFeedbackBtn}</span>
                </>
              )}
            </button>
          </>
        )}
      </form>
    </div>
  );
}
