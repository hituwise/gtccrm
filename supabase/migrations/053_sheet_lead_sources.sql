-- ============================================================
-- 053_sheet_lead_sources.sql
--
-- Google Sheets → leads intake for nurture sequences.
--
-- A "source" is one configured sheet tab: where to read it, how the
-- columns map to contacts, which tag to apply, and how often the cron
-- should poll it. Adding that tag is what starts a nurture automation
-- (trigger_type = 'tag_added'), so this table never talks to the
-- automation engine directly.
--
-- Also:
--   * records every sync attempt in sheet_lead_runs (audit + UI), and
--   * adds contacts.opted_out_at so a STOP reply suppresses future
--     nurture sends (the webhook sets it; the engine checks it).
--
-- Idempotent, like the rest of the migrations.
-- ============================================================

-- ------------------------------------------------------------
-- 1. Lead sources
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.sheet_lead_sources (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  sheet_url TEXT NOT NULL,
  spreadsheet_id TEXT NOT NULL,
  -- Tab id from the URL's `gid` (defaults to the first tab, "0").
  gid TEXT NOT NULL DEFAULT '0',
  -- 1-based row that contains the column headings.
  header_row INTEGER NOT NULL DEFAULT 1 CHECK (header_row >= 1),
  -- { phone, name, email, company, tags } → sheet header names.
  column_map JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- ISO-3166 alpha-2 used to complete national-format numbers.
  default_country TEXT NOT NULL DEFAULT 'IN',
  -- Tag applied to every synced contact; the tag_added automation
  -- picks it up. Auto-created at source-creation time when missing.
  tag_id UUID REFERENCES public.tags(id) ON DELETE SET NULL,
  -- Persist unmapped columns as account custom fields.
  save_extra_fields BOOLEAN NOT NULL DEFAULT TRUE,
  sync_interval_minutes INTEGER NOT NULL DEFAULT 15
    CHECK (sync_interval_minutes BETWEEN 5 AND 10080),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  last_synced_at TIMESTAMPTZ,
  last_status TEXT CHECK (last_status IN ('success', 'partial', 'failed')),
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sheet_lead_sources_account
  ON public.sheet_lead_sources(account_id);
CREATE INDEX IF NOT EXISTS idx_sheet_lead_sources_active
  ON public.sheet_lead_sources(is_active) WHERE is_active = TRUE;

ALTER TABLE public.sheet_lead_sources ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS sheet_lead_sources_select ON public.sheet_lead_sources;
CREATE POLICY sheet_lead_sources_select ON public.sheet_lead_sources
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS sheet_lead_sources_admin ON public.sheet_lead_sources;
CREATE POLICY sheet_lead_sources_admin ON public.sheet_lead_sources
  FOR ALL USING (is_account_member(account_id, 'admin'))
  WITH CHECK (is_account_member(account_id, 'admin'));

DROP TRIGGER IF EXISTS set_updated_at ON public.sheet_lead_sources;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.sheet_lead_sources
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- ------------------------------------------------------------
-- 2. Sync run log
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.sheet_lead_runs (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  source_id UUID NOT NULL REFERENCES public.sheet_lead_sources(id) ON DELETE CASCADE,
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'running'
    CHECK (status IN ('running', 'success', 'partial', 'failed')),
  rows_total INTEGER NOT NULL DEFAULT 0,
  inserted INTEGER NOT NULL DEFAULT 0,
  updated INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0,
  invalid INTEGER NOT NULL DEFAULT 0,
  enrolled INTEGER NOT NULL DEFAULT 0,
  triggered_by TEXT NOT NULL DEFAULT 'manual'
    CHECK (triggered_by IN ('manual', 'cron', 'api')),
  error TEXT,
  -- Per-row failures (capped) so the UI can explain a partial run.
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_sheet_lead_runs_source
  ON public.sheet_lead_runs(source_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_sheet_lead_runs_account
  ON public.sheet_lead_runs(account_id, started_at DESC);

ALTER TABLE public.sheet_lead_runs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS sheet_lead_runs_select ON public.sheet_lead_runs;
CREATE POLICY sheet_lead_runs_select ON public.sheet_lead_runs
  FOR SELECT USING (is_account_member(account_id));

GRANT ALL ON TABLE public.sheet_lead_sources TO service_role, authenticated;
GRANT ALL ON TABLE public.sheet_lead_runs TO service_role, authenticated;

-- ------------------------------------------------------------
-- 3. Opt-out persistence
--
-- Until now a STOP reply only flipped ai_autoreply_disabled on that one
-- conversation. Nurture sequences need a contact-level flag so the
-- engine stops sending to someone who asked us to stop.
-- ------------------------------------------------------------
ALTER TABLE public.contacts
  ADD COLUMN IF NOT EXISTS opted_out_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_contacts_opted_out
  ON public.contacts(account_id) WHERE opted_out_at IS NOT NULL;

-- ------------------------------------------------------------
-- 4. Allow 'cancelled' pending executions
--
-- stop-on-reply / opt-out mark queued waits as cancelled instead of
-- deleting them, so the history stays auditable.
-- ------------------------------------------------------------
ALTER TABLE public.automation_pending_executions
  DROP CONSTRAINT IF EXISTS automation_pending_executions_status_check;
ALTER TABLE public.automation_pending_executions
  ADD CONSTRAINT automation_pending_executions_status_check
  CHECK (status IN ('pending', 'running', 'done', 'failed', 'cancelled'));
