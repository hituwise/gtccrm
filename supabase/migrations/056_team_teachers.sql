-- ============================================================
-- 056_team_teachers
--
-- Lightweight teacher / team availability roster for GOC & GTC
-- demos (no CRM login account required). Used by Settings -> Team,
-- the AI prompt builder (only offer valid teacher demo slots), and
-- Telegram admin management.
-- ============================================================

CREATE TABLE IF NOT EXISTS public.team_teachers (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  program     TEXT NOT NULL DEFAULT 'GOC' CHECK (program IN ('GOC', 'GTC', 'BOTH')),
  is_active   BOOLEAN NOT NULL DEFAULT true,
  weekly_days JSONB NOT NULL DEFAULT '["Monday","Tuesday","Wednesday","Thursday","Friday","Saturday"]'::jsonb,
  daily_slots JSONB NOT NULL DEFAULT '["10:00 AM","4:00 PM","6:00 PM"]'::jsonb,
  notes       TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_team_teachers_account
  ON public.team_teachers(account_id, is_active);

ALTER TABLE public.team_teachers ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE tablename = 'team_teachers' AND policyname = 'team_teachers_account_member'
  ) THEN
    CREATE POLICY team_teachers_account_member ON public.team_teachers
      FOR ALL
      USING (public.is_account_member(account_id))
      WITH CHECK (public.is_account_member(account_id));
  END IF;
END $$;
