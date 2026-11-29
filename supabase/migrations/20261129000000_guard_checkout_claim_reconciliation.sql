-- Keep paid/completed attempts reserved until their subscription is reconciled.
-- The runner owns the transaction; historical rows are verified lazily, not guessed.
ALTER TABLE public.billing_checkout_sessions
  ADD COLUMN IF NOT EXISTS resolved_at timestamptz;
CREATE INDEX IF NOT EXISTS billing_checkout_sessions_unresolved_user_plan_idx
  ON public.billing_checkout_sessions (user_id, plan, created_at DESC, id DESC)
  WHERE status IN ('complete', 'expired') AND resolved_at IS NULL;

-- Serialize eligibility and checkout claims with canonical subscription writers.
-- Time alone cannot prove an open session expired: it might already have completed.
CREATE OR REPLACE FUNCTION public.claim_billing_checkout_session(p_user_id uuid, p_plan text)
RETURNS jsonb LANGUAGE plpgsql SET search_path TO 'pg_catalog', 'public' AS $$
DECLARE
  current_session public.billing_checkout_sessions%ROWTYPE;
  subscription_status text;
  normalized_plan text := btrim(p_plan);
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'user_id is required' USING ERRCODE = '23502';
  END IF;
  IF normalized_plan IS NULL OR normalized_plan <> 'premium_monthly' THEN
    RAISE EXCEPTION 'unsupported billing plan' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext(p_user_id::text), hashtext('billing_storage_transition'));
  PERFORM pg_advisory_xact_lock(hashtext(p_user_id::text), hashtext(normalized_plan));
  SELECT status INTO subscription_status FROM public.billing_subscriptions WHERE user_id = p_user_id;
  IF FOUND AND (subscription_status IS NULL OR subscription_status NOT IN ('canceled', 'incomplete_expired')) THEN
    RETURN jsonb_build_object('action', 'ineligible', 'session', NULL);
  END IF;

  -- Include historical expired rows: the previous implementation used local time
  -- to expire them without observing Stripe. Resolve at most one per request.
  SELECT * INTO current_session FROM public.billing_checkout_sessions
  WHERE user_id = p_user_id AND plan = normalized_plan
    AND status IN ('complete', 'expired') AND resolved_at IS NULL
  ORDER BY created_at DESC, id DESC LIMIT 1 FOR UPDATE;
  IF FOUND THEN
    RETURN jsonb_build_object('action', 'reconcile', 'session', to_jsonb(current_session));
  END IF;

  UPDATE public.billing_checkout_sessions SET status = 'failed'
  WHERE user_id = p_user_id AND plan = normalized_plan AND status = 'creating'
    AND updated_at < pg_catalog.now() - interval '5 minutes';

  SELECT * INTO current_session FROM public.billing_checkout_sessions
  WHERE user_id = p_user_id AND plan = normalized_plan AND status IN ('creating', 'open')
  ORDER BY created_at DESC, id DESC LIMIT 1 FOR UPDATE;
  IF FOUND THEN
    RETURN jsonb_build_object('action', CASE
      WHEN current_session.status = 'creating' THEN 'creating'
      WHEN current_session.expires_at <= pg_catalog.now() THEN 'reconcile'
      ELSE 'reused' END, 'session', to_jsonb(current_session));
  END IF;

  INSERT INTO public.billing_checkout_sessions (user_id, plan, status)
  VALUES (p_user_id, normalized_plan, 'creating') RETURNING * INTO current_session;
  RETURN jsonb_build_object('action', 'claimed', 'session', to_jsonb(current_session));
END;
$$;

-- Record provider-confirmed terminal state. Completion releases its reservation
-- only after the same subscription exists locally, or Stripe proves that exact
-- subscription is terminal. Callers validate provider mode/customer ownership.
-- NULL user_id is reserved for signature-verified webhook handling by service_role.
CREATE OR REPLACE FUNCTION public.resolve_billing_checkout_session(
  p_user_id uuid, p_session_id text, p_status text,
  p_subscription_id text DEFAULT NULL, p_subscription_terminal boolean DEFAULT false
) RETURNS jsonb LANGUAGE plpgsql SET search_path TO 'pg_catalog', 'public' AS $$
DECLARE
  current_session public.billing_checkout_sessions%ROWTYPE;
  can_resolve boolean := false;
BEGIN
  IF p_session_id IS NULL OR p_session_id !~ '^cs_(test|live)_[^[:space:]]+$'
    OR p_status IS NULL OR p_status NOT IN ('complete', 'expired')
    OR (p_subscription_id IS NOT NULL AND p_subscription_id !~ '^sub_[^[:space:]]+$') THEN
    RAISE EXCEPTION 'invalid checkout resolution input' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO current_session FROM public.billing_checkout_sessions
  WHERE stripe_checkout_session_id = p_session_id
    AND (p_user_id IS NULL OR user_id = p_user_id);
  IF NOT FOUND THEN RETURN NULL; END IF;

  PERFORM pg_advisory_xact_lock(hashtext(current_session.user_id::text), hashtext('billing_storage_transition'));
  PERFORM pg_advisory_xact_lock(hashtext(current_session.user_id::text), hashtext(current_session.plan));
  SELECT * INTO current_session FROM public.billing_checkout_sessions
  WHERE id = current_session.id FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;

  -- A delayed expiration must never undo observed completion.
  IF p_status = 'expired' AND current_session.status = 'complete' THEN
    RETURN to_jsonb(current_session);
  END IF;
  IF current_session.status NOT IN ('open', 'complete', 'expired') THEN
    RETURN NULL;
  END IF;

  IF p_status = 'expired' THEN
    can_resolve := true;
  ELSIF p_subscription_id IS NOT NULL THEN
    SELECT COALESCE(p_subscription_terminal, false) OR EXISTS (
      SELECT 1 FROM public.billing_subscriptions
      WHERE user_id = current_session.user_id AND stripe_subscription_id = p_subscription_id
    ) INTO can_resolve;
  END IF;

  UPDATE public.billing_checkout_sessions
  SET status = p_status,
      resolved_at = CASE
        WHEN can_resolve THEN COALESCE(resolved_at, pg_catalog.now())
        WHEN p_status = 'complete' AND current_session.status <> 'complete' THEN NULL
        ELSE resolved_at END
  WHERE id = current_session.id RETURNING * INTO current_session;
  RETURN to_jsonb(current_session);
END;
$$;

REVOKE ALL ON FUNCTION public.claim_billing_checkout_session(uuid,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_billing_checkout_session(uuid,text) TO service_role;
REVOKE ALL ON FUNCTION public.resolve_billing_checkout_session(uuid,text,text,text,boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_billing_checkout_session(uuid,text,text,text,boolean) TO service_role;
