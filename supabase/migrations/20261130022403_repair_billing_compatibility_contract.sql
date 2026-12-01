-- Reassert the reviewed November billing contract without rewriting applied history.
-- Pending November files still run first; this forward repair also fixes targets
-- whose ledger already names those files but whose installed definitions drifted.
-- The runner owns this transaction. Commit it before the separate index repair.
-- No billing/job rows are rewritten and unresolved reservations are never guessed.

-- Refuse an unexpected actor, function owner, or existing column shape so an
-- additive compatibility repair cannot silently change another security contract.
-- Inputs are fixed reviewed signatures; catalog reads precede all schema changes.
DO $preflight$
BEGIN
  IF CURRENT_USER <> 'postgres' THEN
    RAISE EXCEPTION 'Billing compatibility repair requires the postgres migration actor'
      USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc
    WHERE oid IN (
      pg_catalog.to_regprocedure('public.resolve_canonical_storage_status_for_user(uuid)'),
      pg_catalog.to_regprocedure('public.create_job_with_storage_quota(uuid,jsonb,text,integer,integer)'),
      pg_catalog.to_regprocedure('public.claim_billing_checkout_session(uuid,text)'),
      pg_catalog.to_regprocedure('public.resolve_billing_checkout_session(uuid,text,text,text,boolean)')
    ) AND pg_catalog.pg_get_userbyid(proowner) <> 'postgres'
  ) THEN
    RAISE EXCEPTION 'Billing compatibility repair found unexpected function ownership'
      USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute
    WHERE attrelid = pg_catalog.to_regclass('public.billing_checkout_sessions')
      AND attname = 'resolved_at' AND NOT attisdropped
      AND (atttypid <> 'timestamptz'::pg_catalog.regtype OR attnotnull OR atthasdef
        OR attgenerated <> '' OR attidentity <> '')
  ) THEN
    RAISE EXCEPTION 'Billing compatibility repair found an unexpected resolved_at column'
      USING ERRCODE = '55000';
  END IF;
END;
$preflight$;

-- Map trusted local billing rows to storage state under the per-user billing
-- lock. A customer without a subscription permits Free creation but cannot
-- authorize archive transitions. Initial payment expiry also stays Free without
-- passing the canonical terminal_free checks in the overflow-lock and delete RPCs.
CREATE OR REPLACE FUNCTION "public"."resolve_canonical_storage_status_for_user"("p_user_id" "uuid") RETURNS "text"
    LANGUAGE "plpgsql"
    SET "search_path" TO 'pg_catalog', 'public'
    AS $$
DECLARE
  has_customer_mapping boolean;
  subscription_status text;
  subscription_current_period_end timestamptz;
  subscription_cancel_at_period_end boolean;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'user_id is required'
      USING ERRCODE = '23502';
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext(p_user_id::text),
    hashtext('billing_storage_transition')
  );

  SELECT EXISTS (
    SELECT 1
    FROM public.billing_customers
    WHERE user_id = p_user_id
  )
  INTO has_customer_mapping;

  SELECT
    status,
    current_period_end,
    cancel_at_period_end
  INTO
    subscription_status,
    subscription_current_period_end,
    subscription_cancel_at_period_end
  FROM public.billing_subscriptions
  WHERE user_id = p_user_id;

  IF NOT FOUND THEN
    RETURN CASE
      WHEN has_customer_mapping THEN 'free_unsubscribed'
      ELSE 'terminal_free'
    END;
  END IF;

  IF subscription_status = 'active' THEN
    IF subscription_cancel_at_period_end THEN
      RETURN CASE
        WHEN subscription_current_period_end IS NOT NULL
         AND subscription_current_period_end > statement_timestamp()
          THEN 'premium_canceling'
        ELSE 'billing_reconciliation_pending'
      END;
    END IF;

    RETURN 'premium_active';
  END IF;

  IF subscription_status IN ('past_due', 'unpaid') THEN
    RETURN 'payment_recovery';
  END IF;

  IF subscription_status = 'incomplete' THEN
    RETURN 'sync_pending';
  END IF;

  IF subscription_status = 'incomplete_expired' THEN
    RETURN 'free_unsubscribed';
  END IF;

  IF subscription_status = 'canceled' THEN
    RETURN 'terminal_free';
  END IF;

  RETURN 'non_entitled_non_terminal';
END;
$$;

-- Insert one user's job only after canonical billing and both storage quotas
-- are checked. Keep the billing lock before the quota lock so subscription
-- writes and concurrent creates cannot bypass the Free or retained limits.
CREATE OR REPLACE FUNCTION "public"."create_job_with_storage_quota"("p_user_id" "uuid", "p_job_data" "jsonb", "p_storage_status" "text", "p_active_job_limit" integer, "p_absolute_retained_job_limit" integer) RETURNS "jsonb"
    LANGUAGE "plpgsql"
    SET "search_path" TO 'pg_catalog', 'public'
    AS $$
DECLARE
  active_count integer;
  retained_count integer;
  effective_active_limit integer;
  created_job public.jobs%ROWTYPE;
  normalized_storage_status text;
  canonical_storage_status text;
BEGIN
  normalized_storage_status := pg_catalog.btrim(p_storage_status);

  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'user_id is required'
      USING ERRCODE = '23502';
  END IF;

  IF p_job_data IS NULL OR jsonb_typeof(p_job_data) <> 'object' THEN
    RAISE EXCEPTION 'job_data must be a json object'
      USING ERRCODE = '22023';
  END IF;

  IF p_active_job_limit IS NULL OR p_active_job_limit <= 0 THEN
    RAISE EXCEPTION 'active job limit must be positive'
      USING ERRCODE = '22023';
  END IF;

  IF p_absolute_retained_job_limit IS NULL OR p_absolute_retained_job_limit <= 0 THEN
    RAISE EXCEPTION 'absolute retained job limit must be positive'
      USING ERRCODE = '22023';
  END IF;

  IF p_active_job_limit > p_absolute_retained_job_limit THEN
    RAISE EXCEPTION 'active job limit cannot exceed retained job limit'
      USING ERRCODE = '22023';
  END IF;

  IF normalized_storage_status IS NULL
     OR normalized_storage_status = ''
     OR normalized_storage_status NOT IN (
       'premium_active', 'premium_canceling', 'terminal_free',
       'free_unsubscribed', 'sync_pending'
     ) THEN
    RETURN jsonb_build_object(
      'created', false,
      'code', 'STORAGE_CREATE_STATUS_NOT_ALLOWED',
      'reason', 'storage_status_not_allowed',
      'storageStatus', normalized_storage_status
    );
  END IF;

  canonical_storage_status :=
    public.resolve_canonical_storage_status_for_user(p_user_id);

  IF canonical_storage_status IS DISTINCT FROM normalized_storage_status THEN
    RETURN jsonb_build_object(
      'created', false,
      'code', 'BILLING_STATUS_UNAVAILABLE',
      'reason', 'billing_status_changed',
      'storageStatus', normalized_storage_status,
      'canonicalStorageStatus', canonical_storage_status
    );
  END IF;

  effective_active_limit := CASE
    WHEN normalized_storage_status IN ('terminal_free', 'free_unsubscribed', 'sync_pending')
      THEN p_active_job_limit
    ELSE p_absolute_retained_job_limit
  END;

  PERFORM pg_advisory_xact_lock(
    hashtext(p_user_id::text),
    hashtext('jobs_create_quota')
  );

  -- Share one snapshot even when direct deletes do not take the quota lock.
  SELECT
    COUNT(*) FILTER (WHERE storage_state = 'active')::integer,
    COUNT(*)::integer
  INTO active_count, retained_count
  FROM public.jobs
  WHERE user_id = p_user_id;

  IF active_count >= effective_active_limit THEN
    RETURN jsonb_build_object(
      'created', false,
      'code', 'STORAGE_LIMIT_EXCEEDED',
      'reason', 'active_limit_exceeded',
      'activeCount', active_count,
      'retainedTotalCount', retained_count,
      'activeLimit', effective_active_limit,
      'absoluteRetainedLimit', p_absolute_retained_job_limit
    );
  END IF;

  IF retained_count >= p_absolute_retained_job_limit THEN
    RETURN jsonb_build_object(
      'created', false,
      'code', 'STORAGE_LIMIT_EXCEEDED',
      'reason', 'retained_limit_exceeded',
      'activeCount', active_count,
      'retainedTotalCount', retained_count,
      'activeLimit', effective_active_limit,
      'absoluteRetainedLimit', p_absolute_retained_job_limit
    );
  END IF;

  WITH incoming AS (
    SELECT *
    FROM jsonb_to_record(p_job_data) AS incoming(
      company text,
      position text,
      status text,
      notes text,
      salary_min integer,
      salary_max integer,
      status_date timestamptz
    )
  )
  INSERT INTO public.jobs (
    user_id,
    company,
    position,
    status,
    notes,
    salary_min,
    salary_max,
    status_date,
    storage_state
  )
  SELECT
    p_user_id,
    incoming.company,
    incoming.position,
    incoming.status,
    incoming.notes,
    incoming.salary_min,
    incoming.salary_max,
    incoming.status_date,
    'active'
  FROM incoming
  RETURNING * INTO created_job;

  RETURN jsonb_build_object(
    'created', true,
    'job', to_jsonb(created_job),
    'activeCountBeforeCreate', active_count,
    'retainedTotalCountBeforeCreate', retained_count,
    'activeLimit', effective_active_limit,
    'absoluteRetainedLimit', p_absolute_retained_job_limit
  );
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_canonical_storage_status_for_user(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_canonical_storage_status_for_user(uuid) TO service_role;
REVOKE ALL ON FUNCTION public.create_job_with_storage_quota(uuid, jsonb, text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_job_with_storage_quota(uuid, jsonb, text, integer, integer) TO service_role;

ALTER TABLE public.billing_checkout_sessions
  ADD COLUMN IF NOT EXISTS resolved_at timestamptz;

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
      WHEN current_session.expires_at <= pg_catalog.clock_timestamp() THEN 'reconcile'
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

-- Make invoker mode explicit even when replacing an unexpectedly changed function.
ALTER FUNCTION public.resolve_canonical_storage_status_for_user(uuid) SECURITY INVOKER;
ALTER FUNCTION public.create_job_with_storage_quota(uuid,jsonb,text,integer,integer) SECURITY INVOKER;
ALTER FUNCTION public.claim_billing_checkout_session(uuid,text) SECURITY INVOKER;
ALTER FUNCTION public.resolve_billing_checkout_session(uuid,text,text,text,boolean) SECURITY INVOKER;

-- Verify the exact four RPC security boundaries before the runner records success.
-- Missing routines, inherited client grants, or unpinned paths abort this transaction.
DO $postconditions$
DECLARE
  routine oid;
BEGIN
  FOREACH routine IN ARRAY ARRAY[
    pg_catalog.to_regprocedure('public.resolve_canonical_storage_status_for_user(uuid)')::oid,
    pg_catalog.to_regprocedure('public.create_job_with_storage_quota(uuid,jsonb,text,integer,integer)')::oid,
    pg_catalog.to_regprocedure('public.claim_billing_checkout_session(uuid,text)')::oid,
    pg_catalog.to_regprocedure('public.resolve_billing_checkout_session(uuid,text,text,text,boolean)')::oid
  ] LOOP
    IF routine IS NULL OR NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc
      WHERE oid = routine AND pg_catalog.pg_get_userbyid(proowner) = 'postgres'
        AND NOT prosecdef AND proconfig = ARRAY['search_path=pg_catalog, public']::text[]
        AND NOT pg_catalog.has_function_privilege('anon', oid, 'EXECUTE')
        AND NOT pg_catalog.has_function_privilege('authenticated', oid, 'EXECUTE')
        AND pg_catalog.has_function_privilege('service_role', oid, 'EXECUTE')
        AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.aclexplode(
            COALESCE(proacl, pg_catalog.acldefault('f', proowner))
          ) AS acl
          WHERE acl.privilege_type = 'EXECUTE'
            AND acl.grantee NOT IN (proowner, 'service_role'::pg_catalog.regrole::oid)
        )
        AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_roles AS role
          -- Superusers bypass ACLs intrinsically; reject all other inherited
          -- execution paths, including membership in an otherwise allowed role.
          WHERE NOT role.rolsuper
            AND role.oid NOT IN (proowner, 'service_role'::pg_catalog.regrole::oid)
            AND pg_catalog.has_function_privilege(role.oid, routine, 'EXECUTE')
        )
    ) THEN
      RAISE EXCEPTION 'Billing compatibility repair failed its RPC security postcondition'
        USING ERRCODE = '55000';
    END IF;
  END LOOP;
END;
$postconditions$;
