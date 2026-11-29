-- Run after the resolved_at column migration commits, releasing its ACCESS
-- EXCLUSIVE lock before scanning the table. The runner owns each transaction,
-- so use ordinary CREATE INDEX here; CONCURRENTLY cannot run in that transaction.
-- This build still blocks writes. Keep billing writers paused during the cutover
-- documented in docs/stripe-phase2-handoff.md.
CREATE INDEX IF NOT EXISTS billing_checkout_sessions_unresolved_user_plan_idx
  ON public.billing_checkout_sessions (user_id, plan, created_at DESC, id DESC)
  WHERE status IN ('complete', 'expired') AND resolved_at IS NULL;
