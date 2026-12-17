-- ============================================================
-- 059_team_teachers_day_wise_slots
--
-- Add per-day slot mapping (`day_slots`) on team_teachers so each
-- teacher can have different demo timings on different days of
-- the week (e.g. {"Monday":["10:00 AM","4:00 PM"],"Tuesday":["6:00 PM"]}).
-- ============================================================

ALTER TABLE public.team_teachers
  ADD COLUMN IF NOT EXISTS day_slots JSONB NOT NULL DEFAULT '{}'::jsonb;
