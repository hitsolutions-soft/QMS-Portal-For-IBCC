export type PublicLang = 'en' | 'ur';

export type LocaleMap = Record<string, string>;

export type PublicRoute =
  | { kind: 'home' }
  | { kind: 'track'; token: string; branchRef?: string; ticketNumber?: string }
  | { kind: 'feedback'; branchRef: string; questionnaireCode: string; ticketNumber: string; token: string }
  | { kind: 'not-found' };

export interface PublicQueueStatus {
  found: boolean;
  lookup_mode?: 'token' | 'manual' | null;
  code?: string | null;
  ticket_number: string | null;
  status: string | null;
  priority?: string | null;
  branch_name: string | null;
  branch_code: string | null;
  department_name: string | null;
  department_code?: string | null;
  counter_number: number | null;
  counter_name: string | null;
  currently_serving_ticket: string | null;
  upcoming_tickets: string[];
  queue_position: number | null;
  waiting_ahead: number | null;
  /** Waiting tickets after this one (same department, today). Null if not reported. */
  waiting_behind?: number | null;
  /** Up to 3 ticket numbers immediately before / after this one. */
  tickets_ahead?: string[];
  tickets_behind?: string[];
  estimated_wait_minutes: number | null;
  issued_at?: string | null;
  called_at?: string | null;
  served_at?: string | null;
  completed_at?: string | null;
  last_updated_at: string | null;
  last_sync_at: string | null;
  branch_is_connected: boolean | null;
  qr_tracking_enabled?: boolean;
  server_time?: string | null;
  error?: string | null;
}

export interface ActiveBranchOption {
  branch_code: string;
  branch_name: string;
}

export interface ActiveBranchesResult {
  branches: ActiveBranchOption[];
  error?: string;
}

export type FeedbackQuestionType =
  | 'rating'
  | 'emoji'
  | 'numeric_scale'
  | 'yes_no'
  | 'multiple_choice'
  | 'checkbox'
  | 'free_text';

export interface QuestionnaireOption {
  key: string;
  labels: LocaleMap;
  isComplaintTrigger?: boolean;
}

export interface QuestionnaireQuestion {
  question_key: string;
  question_type: FeedbackQuestionType;
  display_order: number;
  is_required: boolean;
  is_enabled: boolean;
  is_primary_score?: boolean;
  is_complaint_trigger?: boolean;
  label: LocaleMap;
  help_text?: LocaleMap;
  config?: {
    maxStars?: number;
    scale?: number;
    min?: number;
    max?: number;
    minLabel?: LocaleMap;
    maxLabel?: LocaleMap;
    yesLabel?: LocaleMap;
    noLabel?: LocaleMap;
    options?: QuestionnaireOption[];
    maxLength?: number;
    placeholder?: LocaleMap;
  };
}

export interface PublicQuestionnaire {
  code: string;
  version_number: number;
  default_language: string;
  supported_languages: string[];
  title: LocaleMap;
  description?: LocaleMap;
  welcome_text?: LocaleMap;
  thank_you_text?: LocaleMap;
  submission_rules?: {
    allowAnonymous?: boolean;
    requireTicketLink?: boolean;
    allowMultiplePerTicket?: boolean;
    ticketLinkWindowHours?: number;
    requireCompletedTicket?: boolean;
    complaintScoreThreshold?: number;
  };
  questions: QuestionnaireQuestion[];
}

export interface FeedbackConfigResponse {
  found?: boolean;
  branches: ActiveBranchOption[];
  branch_code?: string;
  branch_name?: string;
  ticket_number?: string | null;
  department_name?: string | null;
  source?: string;
  questionnaire?: PublicQuestionnaire;
  error?: string;
}

export interface TicketValidationResponse {
  valid: boolean;
  ticket_number?: string;
  department_name?: string;
  message: string;
}

export interface FeedbackAnswerInput {
  question_key: string;
  question_type: FeedbackQuestionType;
  numeric_value?: number | null;
  boolean_value?: boolean | null;
  option_values?: string[] | null;
  text_value?: string | null;
}

export interface FeedbackSubmitResponse {
  success: boolean;
  code?: string;
  reference_code?: string;
  branch_code?: string;
  branch_name?: string;
  ticket_number?: string | null;
  submitted_at?: string;
  thank_you_text?: LocaleMap;
  message?: string;
  error?: string;
}
