-- ============================================================
-- 057_team_teachers_custom_product
--
-- Allow any custom product/course name (e.g. GOC, GTC, BOTH,
-- or manually entered "Other" product names) on team_teachers.
-- ============================================================

ALTER TABLE public.team_teachers
  DROP CONSTRAINT IF EXISTS team_teachers_program_check;

ALTER TABLE public.team_teachers
  ADD CONSTRAINT team_teachers_program_nonempty
  CHECK (char_length(trim(program)) > 0);
