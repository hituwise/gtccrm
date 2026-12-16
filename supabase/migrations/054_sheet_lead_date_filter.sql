-- ============================================================
-- 054_sheet_lead_date_filter.sql
--
-- Optional "leads from" cutoff for Google Sheets sources.
--
-- A sheet often has years of history. `lead_since` lets a source import
-- only rows whose mapped date column is on or after that day, so a
-- nurture sequence starts with recent leads instead of blasting the
-- whole backlog.
--
-- Rows with a blank or unrecognizable date are still imported: the
-- cutoff only drops rows we can positively date before it.
-- ============================================================

ALTER TABLE public.sheet_lead_sources
  ADD COLUMN IF NOT EXISTS lead_since DATE;

ALTER TABLE public.sheet_lead_runs
  ADD COLUMN IF NOT EXISTS filtered INTEGER NOT NULL DEFAULT 0;

COMMENT ON COLUMN public.sheet_lead_sources.lead_since IS
  'Skip sheet rows dated before this day. Requires a date entry in column_map.';
COMMENT ON COLUMN public.sheet_lead_runs.filtered IS
  'Rows skipped because they were dated before the source lead_since cutoff.';
