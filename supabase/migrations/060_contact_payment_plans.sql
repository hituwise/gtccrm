-- ============================================================
-- 060_contact_payment_plans
--
-- Shared payment plan & collection tracking per contact, used by
-- both the Webinars tab and Students tab (and extensible later).
-- ============================================================

CREATE TABLE IF NOT EXISTS public.contact_payment_plans (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id         UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  contact_id         UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  program            TEXT NOT NULL DEFAULT 'GOC',
  plan_name          TEXT NOT NULL DEFAULT 'Standard Plan',
  total_amount       NUMERIC(12, 2) NOT NULL DEFAULT 0,
  paid_amount        NUMERIC(12, 2) NOT NULL DEFAULT 0,
  currency           TEXT NOT NULL DEFAULT 'INR',
  due_date           DATE,
  next_followup_date DATE,
  status             TEXT NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'partial', 'paid', 'overdue', 'cancelled')),
  notes              TEXT,
  created_by         UUID,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_contact_payment_plans_contact
  ON public.contact_payment_plans(account_id, contact_id);

CREATE TABLE IF NOT EXISTS public.contact_payment_transactions (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id    UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  plan_id       UUID NOT NULL REFERENCES public.contact_payment_plans(id) ON DELETE CASCADE,
  contact_id    UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  amount        NUMERIC(12, 2) NOT NULL,
  payment_mode  TEXT NOT NULL DEFAULT 'UPI',
  reference     TEXT,
  notes         TEXT,
  paid_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  recorded_by   UUID,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_contact_payment_tx_plan
  ON public.contact_payment_transactions(plan_id, paid_at DESC);

ALTER TABLE public.contact_payment_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contact_payment_transactions ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE tablename = 'contact_payment_plans' AND policyname = 'contact_payment_plans_account_member'
  ) THEN
    CREATE POLICY contact_payment_plans_account_member ON public.contact_payment_plans
      FOR ALL
      USING (public.is_account_member(account_id))
      WITH CHECK (public.is_account_member(account_id));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE tablename = 'contact_payment_transactions' AND policyname = 'contact_payment_tx_account_member'
  ) THEN
    CREATE POLICY contact_payment_tx_account_member ON public.contact_payment_transactions
      FOR ALL
      USING (public.is_account_member(account_id))
      WITH CHECK (public.is_account_member(account_id));
  END IF;
END $$;
