-- ============================================================================
-- Migration: 20261202000300_expand_ingested_events_aggregate_types.sql
-- Description: Allow Feedback v2 aggregate types emitted by QMS Universal
--              ('feedback_submission', 'feedback_questionnaire') in
--              public.ingested_events, and allow 'cancelled' status in
--              public.branch_current_tickets matching ingest_branch_event_batch.
-- ============================================================================

BEGIN;

ALTER TABLE public.ingested_events
  DROP CONSTRAINT IF EXISTS ingested_events_aggregate_type_check;

ALTER TABLE public.ingested_events
  ADD CONSTRAINT ingested_events_aggregate_type_check
  CHECK (
    aggregate_type IN (
      'ticket',
      'counter',
      'department',
      'dispenser',
      'sequence_reset',
      'branch_sync',
      'feedback',
      'feedback_submission',
      'feedback_questionnaire'
    )
  );

ALTER TABLE public.branch_current_tickets
  DROP CONSTRAINT IF EXISTS branch_current_tickets_status_check;

ALTER TABLE public.branch_current_tickets
  ADD CONSTRAINT branch_current_tickets_status_check
  CHECK (
    status IN (
      'waiting',
      'called',
      'serving',
      'completed',
      'skipped',
      'held',
      'transferred',
      'pending',
      'cleared',
      'cancelled'
    )
  );

COMMIT;
