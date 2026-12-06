BEGIN;

-- Validates the complete public-function boundary before changing any grant.
--
-- Purpose:
--   Fails closed if the reviewed function inventory, required roles, migration
--   actor, or function-owner assumptions have drifted. This prevents a partial
--   ACL repair from silently targeting an unexpected schema or overload.
-- Side effects:
--   None. The block performs catalog reads and raises before any ACL mutation.
DO $preflight$
DECLARE
  expected_signatures constant text[] := ARRAY[
    'advance_billing_subscription_snapshot_version()',
    'claim_billing_checkout_session(p_user_id uuid, p_plan text)',
    'create_job_with_storage_quota(p_user_id uuid, p_job_data jsonb, p_storage_status text, p_active_job_limit integer, p_absolute_retained_job_limit integer)',
    'delete_locked_jobs_for_terminal_free_user(p_user_id uuid, p_storage_status text, p_locked_delete_limit integer)',
    'get_job_storage_counts_for_user(p_user_id uuid)',
    'lock_billing_storage_transition()',
    'lock_overflow_jobs_for_terminal_free_user(p_user_id uuid, p_storage_status text, p_active_job_limit integer, p_locked_reason text, p_locked_policy_version text)',
    'merge_stripe_event_receipt(p_event_id text, p_event_type text, p_livemode boolean, p_stripe_event_created timestamp with time zone, p_result text)',
    'resolve_canonical_storage_status_for_user(p_user_id uuid)',
    'restore_locked_jobs_for_premium_user(p_user_id uuid, p_storage_status text, p_absolute_retained_job_limit integer, p_entitled_price_ids text[])',
    'touch_billing_status_changed_at()',
    'touch_billing_updated_at()',
    'upsert_billing_subscription_authoritative(payload jsonb)',
    'upsert_billing_subscription_if_newer_or_equal(payload jsonb)'
  ];
  actual_signatures text[];
BEGIN
  SELECT array_agg(
    function_catalog.proname
      || '('
      || pg_catalog.pg_get_function_identity_arguments(function_catalog.oid)
      || ')'
    ORDER BY
      function_catalog.proname,
      pg_catalog.pg_get_function_identity_arguments(function_catalog.oid)
  )
  INTO actual_signatures
  FROM pg_catalog.pg_proc AS function_catalog
  JOIN pg_catalog.pg_namespace AS namespace_catalog
    ON namespace_catalog.oid = function_catalog.pronamespace
  WHERE namespace_catalog.nspname = 'public';

  IF actual_signatures IS DISTINCT FROM expected_signatures THEN
    RAISE EXCEPTION
      'Refusing public-function ACL migration: signature inventory drifted'
      USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.unnest(
      ARRAY['anon', 'authenticated', 'postgres', 'service_role']::text[]
    ) AS required_role(role_name)
    WHERE pg_catalog.to_regrole(required_role.role_name) IS NULL
  ) THEN
    RAISE EXCEPTION
      'Refusing public-function ACL migration: required roles are missing'
      USING ERRCODE = '55000';
  END IF;

  IF CURRENT_USER <> 'postgres' THEN
    RAISE EXCEPTION
      'Refusing public-function ACL migration: migration actor is not postgres'
      USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc AS function_catalog
    JOIN pg_catalog.pg_namespace AS namespace_catalog
      ON namespace_catalog.oid = function_catalog.pronamespace
    WHERE namespace_catalog.nspname = 'public'
      AND pg_catalog.pg_get_userbyid(function_catalog.proowner) <> 'postgres'
  ) THEN
    RAISE EXCEPTION
      'Refusing public-function ACL migration: function ownership drifted'
      USING ERRCODE = '55000';
  END IF;
END;
$preflight$;

-- Applies the reviewed function ACL contract by exact resolved signature.
--
-- Purpose:
--   Removes every direct and PUBLIC client execution path from the 12
--   service-only routines while retaining the two approved trigger helpers.
-- Side effects:
--   Changes function ACLs only. The surrounding transaction rolls back all
--   changes if a later postcondition fails.
DO $apply_acl$
DECLARE
  service_only_signatures constant regprocedure[] := ARRAY[
    'public.advance_billing_subscription_snapshot_version()'::regprocedure,
    'public.claim_billing_checkout_session(uuid,text)'::regprocedure,
    'public.create_job_with_storage_quota(uuid,jsonb,text,integer,integer)'::regprocedure,
    'public.delete_locked_jobs_for_terminal_free_user(uuid,text,integer)'::regprocedure,
    'public.get_job_storage_counts_for_user(uuid)'::regprocedure,
    'public.lock_billing_storage_transition()'::regprocedure,
    'public.lock_overflow_jobs_for_terminal_free_user(uuid,text,integer,text,text)'::regprocedure,
    'public.merge_stripe_event_receipt(text,text,boolean,timestamp with time zone,text)'::regprocedure,
    'public.resolve_canonical_storage_status_for_user(uuid)'::regprocedure,
    'public.restore_locked_jobs_for_premium_user(uuid,text,integer,text[])'::regprocedure,
    'public.upsert_billing_subscription_authoritative(jsonb)'::regprocedure,
    'public.upsert_billing_subscription_if_newer_or_equal(jsonb)'::regprocedure
  ];
  client_helper_signatures constant regprocedure[] := ARRAY[
    'public.touch_billing_status_changed_at()'::regprocedure,
    'public.touch_billing_updated_at()'::regprocedure
  ];
  function_signature regprocedure;
BEGIN
  FOREACH function_signature IN ARRAY service_only_signatures LOOP
    EXECUTE pg_catalog.format(
      'REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated',
      function_signature
    );
    EXECUTE pg_catalog.format(
      'GRANT EXECUTE ON FUNCTION %s TO service_role',
      function_signature
    );
  END LOOP;

  FOREACH function_signature IN ARRAY client_helper_signatures LOOP
    EXECUTE pg_catalog.format(
      'GRANT EXECUTE ON FUNCTION %s TO anon, authenticated, service_role',
      function_signature
    );
  END LOOP;
END;
$apply_acl$;

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, anon, authenticated;

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  GRANT EXECUTE ON FUNCTIONS TO service_role;

-- Verifies effective and direct ACLs after the repair but before commit.
--
-- Purpose:
--   Confirms only the two approved trigger helpers remain client-executable,
--   all reviewed functions remain service-role executable, and future public
--   functions cannot inherit client execution from postgres defaults.
-- Side effects:
--   None beyond aborting the surrounding transaction on a failed postcondition.
DO $postconditions$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc AS function_catalog
    JOIN pg_catalog.pg_namespace AS namespace_catalog
      ON namespace_catalog.oid = function_catalog.pronamespace
    WHERE namespace_catalog.nspname = 'public'
      AND (
        (
          function_catalog.proname IN (
            'touch_billing_status_changed_at',
            'touch_billing_updated_at'
          )
          AND (
            NOT pg_catalog.has_function_privilege(
              'anon',
              function_catalog.oid,
              'EXECUTE'
            )
            OR NOT pg_catalog.has_function_privilege(
              'authenticated',
              function_catalog.oid,
              'EXECUTE'
            )
          )
        )
        OR (
          function_catalog.proname NOT IN (
            'touch_billing_status_changed_at',
            'touch_billing_updated_at'
          )
          AND (
            pg_catalog.has_function_privilege(
              'anon',
              function_catalog.oid,
              'EXECUTE'
            )
            OR pg_catalog.has_function_privilege(
              'authenticated',
              function_catalog.oid,
              'EXECUTE'
            )
          )
        )
      )
  ) THEN
    RAISE EXCEPTION
      'Public-function ACL migration left an unexpected client-role boundary'
      USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc AS function_catalog
    JOIN pg_catalog.pg_namespace AS namespace_catalog
      ON namespace_catalog.oid = function_catalog.pronamespace
    WHERE namespace_catalog.nspname = 'public'
      AND NOT pg_catalog.has_function_privilege(
        'service_role',
        function_catalog.oid,
        'EXECUTE'
      )
  ) THEN
    RAISE EXCEPTION
      'Public-function ACL migration left an incomplete service-role boundary'
      USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc AS function_catalog
    JOIN pg_catalog.pg_namespace AS namespace_catalog
      ON namespace_catalog.oid = function_catalog.pronamespace
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(
        function_catalog.proacl,
        pg_catalog.acldefault('f', function_catalog.proowner)
      )
    ) AS function_acl
    WHERE namespace_catalog.nspname = 'public'
      AND function_catalog.proname NOT IN (
        'touch_billing_status_changed_at',
        'touch_billing_updated_at'
      )
      AND function_acl.privilege_type = 'EXECUTE'
      AND (
        function_acl.grantee = 0
        OR function_acl.grantee IN (
          pg_catalog.to_regrole('anon')::oid,
          pg_catalog.to_regrole('authenticated')::oid
        )
      )
  ) THEN
    RAISE EXCEPTION
      'Public-function ACL migration retained a direct service-only client grant'
      USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_default_acl AS default_acl
    CROSS JOIN LATERAL pg_catalog.aclexplode(default_acl.defaclacl)
      AS default_acl_item
    WHERE default_acl.defaclrole = pg_catalog.to_regrole('postgres')::oid
      AND default_acl.defaclnamespace = ('public'::regnamespace)::oid
      AND default_acl.defaclobjtype = 'f'
      AND default_acl_item.privilege_type = 'EXECUTE'
      AND (
        default_acl_item.grantee = 0
        OR default_acl_item.grantee IN (
          pg_catalog.to_regrole('anon')::oid,
          pg_catalog.to_regrole('authenticated')::oid
        )
      )
  ) THEN
    RAISE EXCEPTION
      'Public-function ACL migration retained unsafe function defaults'
      USING ERRCODE = '55000';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_default_acl AS default_acl
    CROSS JOIN LATERAL pg_catalog.aclexplode(default_acl.defaclacl)
      AS default_acl_item
    WHERE default_acl.defaclrole = pg_catalog.to_regrole('postgres')::oid
      AND default_acl.defaclnamespace = ('public'::regnamespace)::oid
      AND default_acl.defaclobjtype = 'f'
      AND default_acl_item.grantee =
        pg_catalog.to_regrole('service_role')::oid
      AND default_acl_item.privilege_type = 'EXECUTE'
  ) THEN
    RAISE EXCEPTION
      'Public-function ACL migration did not preserve service-role defaults'
      USING ERRCODE = '55000';
  END IF;
END;
$postconditions$;

COMMIT;
