-- Commit the contract/column repair before this ordinary index transaction.
-- The pending November index normally already exists; preserve it when exact.
-- Do not combine the files or use CONCURRENTLY in the transactional runner.
-- Keep billing traffic and workers paused: an ordinary build blocks writers.
CREATE INDEX IF NOT EXISTS billing_checkout_sessions_unresolved_user_plan_idx
  ON public.billing_checkout_sessions (user_id, plan, created_at DESC, id DESC)
  WHERE status IN ('complete', 'expired') AND resolved_at IS NULL;

-- IF NOT EXISTS checks only the name. Require the reviewed table, access method,
-- key order, predicate, and ready/valid state; never silently accept a wrong index.
-- This catalog-only postcondition aborts on drift without dropping existing objects.
DO $postconditions$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_index AS i
    JOIN pg_catalog.pg_class AS c ON c.oid = i.indexrelid
    JOIN pg_catalog.pg_am AS am ON am.oid = c.relam
    WHERE i.indexrelid = pg_catalog.to_regclass('public.billing_checkout_sessions_unresolved_user_plan_idx')
      AND i.indrelid = pg_catalog.to_regclass('public.billing_checkout_sessions')
      AND am.amname = 'btree' AND NOT i.indisunique AND NOT i.indisprimary
      AND i.indisvalid AND i.indisready AND i.indislive
      AND i.indnkeyatts = 4 AND i.indnatts = 4 AND i.indexprs IS NULL
      AND ARRAY(
        SELECT a.attname::text
        FROM pg_catalog.unnest(i.indkey) WITH ORDINALITY AS key(attnum, position)
        JOIN pg_catalog.pg_attribute AS a
          ON a.attrelid = i.indrelid AND a.attnum = key.attnum
        ORDER BY key.position
      ) = ARRAY['user_id', 'plan', 'created_at', 'id']::text[]
      -- B-tree flags: ASC/NULLS LAST for user/plan; DESC/NULLS FIRST for time/id.
      AND i.indoption::text = '0 0 3 3'
      AND pg_catalog.pg_get_expr(i.indpred, i.indrelid) =
        $predicate$((status = ANY (ARRAY['complete'::text, 'expired'::text])) AND (resolved_at IS NULL))$predicate$
  ) THEN
    RAISE EXCEPTION 'Billing compatibility repair found an unexpected unresolved-session index'
      USING ERRCODE = '55000';
  END IF;
END;
$postconditions$;
