-- ============================================================
-- 058_webinar_followup
--
-- Webinar follow-up CRM tables synced from Zoom + Systeme.io +
-- gtc_crm.db (via POST /api/v1/webinars/sync) and editable by the
-- team on /webinars.
-- ============================================================

CREATE TABLE IF NOT EXISTS public.webinars (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id          UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  event_id            TEXT NOT NULL,
  title               TEXT NOT NULL,
  event_date          DATE NOT NULL,
  start_ist           TIMESTAMPTZ,
  end_ist             TIMESTAMPTZ,
  duration_minutes    INTEGER NOT NULL DEFAULT 90,
  zoom_meeting_id     TEXT,
  registrations_count INTEGER NOT NULL DEFAULT 0,
  attendance_count    INTEGER NOT NULL DEFAULT 0,
  avg_minutes         NUMERIC(6,1) NOT NULL DEFAULT 0,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (account_id, event_id)
);

CREATE INDEX IF NOT EXISTS idx_webinars_account_date
  ON public.webinars(account_id, event_date DESC);

ALTER TABLE public.webinars ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE tablename = 'webinars' AND policyname = 'webinars_account_member'
  ) THEN
    CREATE POLICY webinars_account_member ON public.webinars
      FOR ALL
      USING (public.is_account_member(account_id))
      WITH CHECK (public.is_account_member(account_id));
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.webinar_attendees (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id             UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  webinar_id             UUID NOT NULL REFERENCES public.webinars(id) ON DELETE CASCADE,
  contact_id             UUID REFERENCES public.contacts(id) ON DELETE SET NULL,
  email                  TEXT NOT NULL,
  name                   TEXT NOT NULL DEFAULT '',
  phone                  TEXT NOT NULL DEFAULT '',
  registered_at          TIMESTAMPTZ,
  first_registered_at    TIMESTAMPTZ,
  lead_age_days          INTEGER,
  total_events_reg       INTEGER NOT NULL DEFAULT 1,
  past_events_attended   INTEGER NOT NULL DEFAULT 0,
  total_times_joined     INTEGER NOT NULL DEFAULT 0,
  past_total_minutes     INTEGER NOT NULL DEFAULT 0,
  watch_minutes          NUMERIC(6,1) NOT NULL DEFAULT 0,
  watch_pct              NUMERIC(5,1) NOT NULL DEFAULT 0,
  segment                TEXT NOT NULL DEFAULT 'registered',
  lead_score             INTEGER NOT NULL DEFAULT 0,
  lifecycle_stage        TEXT NOT NULL DEFAULT 'REGISTERED',
  enrolled               BOOLEAN NOT NULL DEFAULT false,
  source                 TEXT NOT NULL DEFAULT '',
  remark                 TEXT NOT NULL DEFAULT '',
  followup_status        TEXT NOT NULL DEFAULT 'Pending',
  team_notes             TEXT NOT NULL DEFAULT '',
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (account_id, webinar_id, email)
);

CREATE INDEX IF NOT EXISTS idx_webinar_attendees_lookup
  ON public.webinar_attendees(account_id, webinar_id, watch_minutes DESC, lead_score DESC);

ALTER TABLE public.webinar_attendees ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE tablename = 'webinar_attendees' AND policyname = 'webinar_attendees_account_member'
  ) THEN
    CREATE POLICY webinar_attendees_account_member ON public.webinar_attendees
      FOR ALL
      USING (public.is_account_member(account_id))
      WITH CHECK (public.is_account_member(account_id));
  END IF;
END $$;
