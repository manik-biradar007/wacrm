-- ============================================================
-- Migration 042 — keep Meta's reason when an outbound message fails
--
-- Meta's "failed" status webhook carries errors[0].code / title / details.
-- Until now only the word 'failed' was stored, so a red ✕ in the inbox
-- gave no clue why (e.g. 131053 when Meta could not download the media).
-- ============================================================

alter table public.messages
  add column if not exists error_code integer,
  add column if not exists error_message text;
