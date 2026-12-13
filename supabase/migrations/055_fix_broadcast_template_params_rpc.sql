-- ============================================================
-- 055_fix_broadcast_template_params_rpc
--
-- Add create_broadcast_with_recipients_v2 so per-recipient params
-- are passed as a single JSONB array of arrays rather than JSONB[].
-- PostgREST serializes a JS string[][] as a 2D Postgres array
-- {{"a","b"}}, which unnest(p_contact_ids, p_template_params)
-- flattens into N scalar rows with contact_id = NULL on rows 2..N,
-- crashing createBroadcast() with a 500 whenever any recipient has
-- 2+ template parameters.
-- ============================================================

CREATE OR REPLACE FUNCTION public.create_broadcast_with_recipients_v2(
  p_account_id        UUID,
  p_user_id           UUID,
  p_name              TEXT,
  p_template_name     TEXT,
  p_template_language TEXT,
  p_total_recipients  INTEGER,
  p_contact_ids       UUID[],
  p_template_params   JSONB
)
RETURNS TABLE(broadcast_id UUID, recipient_id UUID, contact_id UUID)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_broadcast_id UUID;
BEGIN
  INSERT INTO broadcasts (
    account_id, user_id, name, template_name,
    template_language, status, total_recipients
  )
  VALUES (
    p_account_id, p_user_id, p_name, p_template_name,
    p_template_language, 'sending', p_total_recipients
  )
  RETURNING id INTO v_broadcast_id;

  -- Pair each contact positionally with its JSONB params array
  -- via WITH ORDINALITY so nested arrays are never flattened.
  RETURN QUERY
  WITH ins AS (
    INSERT INTO broadcast_recipients (
      broadcast_id, contact_id, status, template_params
    )
    SELECT
      v_broadcast_id,
      c.cid,
      'pending',
      COALESCE(p.prm, '[]'::jsonb)
    FROM unnest(p_contact_ids) WITH ORDINALITY AS c(cid, ord)
    LEFT JOIN jsonb_array_elements(
      CASE
        WHEN jsonb_typeof(p_template_params) = 'array' THEN p_template_params
        ELSE '[]'::jsonb
      END
    ) WITH ORDINALITY AS p(prm, ord)
      ON p.ord = c.ord
    RETURNING broadcast_recipients.id AS rec_id, broadcast_recipients.contact_id AS rec_contact_id
  )
  SELECT v_broadcast_id, ins.rec_id, ins.rec_contact_id
  FROM ins;
END;
$$;

REVOKE ALL ON FUNCTION public.create_broadcast_with_recipients_v2(UUID, UUID, TEXT, TEXT, TEXT, INTEGER, UUID[], JSONB) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.create_broadcast_with_recipients_v2(UUID, UUID, TEXT, TEXT, TEXT, INTEGER, UUID[], JSONB) FROM anon;
REVOKE ALL ON FUNCTION public.create_broadcast_with_recipients_v2(UUID, UUID, TEXT, TEXT, TEXT, INTEGER, UUID[], JSONB) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.create_broadcast_with_recipients_v2(UUID, UUID, TEXT, TEXT, TEXT, INTEGER, UUID[], JSONB) TO service_role;
