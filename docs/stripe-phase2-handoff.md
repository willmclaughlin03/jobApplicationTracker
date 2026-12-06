# Stripe Phase 2 Handoff

## Checkout reconciliation cutover (2026-11-29)

The checkout reconciliation follow-up changes the app/database contract. Use a
coordinated cutover for `20261129000000_guard_checkout_claim_reconciliation.sql`
and the compatible app in promotion PR #379. The old app rejects the new
`reconcile` action; the new app selects `resolved_at` and calls the new terminal
resolution RPC. Neither deployment order is safe while incompatible app instances
continue to serve billing requests.

1. Qualify the migration chain and billing integration suite against a disposable
   database first. Confirm the intended target and migration history before the
   deployment. If the first migration is already applied, do not assume editing
   its repository file updates that database: reconcile the installed function
   definition through a separately reviewed forward migration before proceeding.
2. Pause incoming app/billing traffic, stop drain jobs and other billing workers,
   and let in-flight requests finish. Keep webhook deliveries retryable (do not
   acknowledge unprocessed events). Disabling new Checkout creation alone does
   not stop checkout-status readers, webhooks, or existing workers.
3. Apply the claim/column/resolver migration and commit it, then apply
   `20261129000100_index_unresolved_checkout_sessions.sql` in its own transaction.
   The ordinary index build is compatible with the transactional runner and
   still blocks writers. Do not combine both files into one transaction or use
   `CREATE INDEX CONCURRENTLY` inside the runner's transaction. The column change's
   stronger lock must be released before the index scan starts.
4. On that exact target, verify the nullable timestamp column and both service-only
   RPCs before the new app receives traffic. Also verify the installed claim body
   uses `clock_timestamp()` for open-session expiry and accepts unresolved rows,
   and refresh/wait for the PostgREST schema cache. Run these read-only catalog
   checks using the deployment's trusted database connection:

   ```sql
   SELECT data_type, is_nullable
   FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name = 'billing_checkout_sessions'
     AND column_name = 'resolved_at';
   -- Require exactly: timestamp with time zone | YES

   SELECT pg_get_functiondef('public.claim_billing_checkout_session(uuid,text)'::regprocedure);
   SELECT pg_get_functiondef('public.resolve_billing_checkout_session(uuid,text,text,text,boolean)'::regprocedure);

   SELECT role_name, routine,
          has_function_privilege(role_name, routine, 'EXECUTE') AS can_execute
   FROM (VALUES ('anon'), ('authenticated'), ('service_role')) AS roles(role_name)
   CROSS JOIN (VALUES
     ('public.claim_billing_checkout_session(uuid,text)'),
     ('public.resolve_billing_checkout_session(uuid,text,text,text,boolean)')
   ) AS routines(routine);
   -- Require false for anon/authenticated and true for service_role.

   SELECT indisvalid, indisready FROM pg_index
   WHERE indexrelid = 'public.billing_checkout_sessions_unresolved_user_plan_idx'::regclass;
   -- Require true | true.
   ```

5. Deploy all compatible app instances and workers while traffic stays paused.
   Confirm checkout handles `reconcile`, session reads select `resolved_at`, and
   the drain requires durable resolution. Smoke-test an authenticated session
   read and a provider-backed reconciliation in the qualified environment, then
   resume traffic and workers and observe webhook retries.

If qualification or the column/RPC checks fail, keep traffic paused. Rolling back
only the app is unsafe once the new claim RPC is enabled; a rollback must keep a
compatible app/database pair under the same traffic pause. Existing unresolved
reservations must be preserved.

This repository change does not apply hosted migrations or certify a target
database. Record target-specific column checks, SQL concurrency results, migration
qualification, and deployment evidence before removing the cutover gate. This is
pre-production; no current paid-user regression is being claimed.

## Installed-contract repair preparation (2026-11-29)

This section records local repair preparation, not database qualification or
cutover approval. The owner-confirmed application database is
`apxfjggdcybjticrnbpk`, used by the selected deployment
`https://job-application-tracker-iqb6pvjsv-track-the-app.vercel.app/` at application
commit `2b8401538e3237faff83ae6c162c7a8e82b54ffb`. The repair PR branches from that
`main` commit, whose tree matches reviewed staging
`2167907572b843f852cee0cc724930a985f6d643`.
Reconfirm that attribution and the installed catalog before any later cutover.

Read-only inspection found the three July ledger entries, the July claim/storage
function bodies, and no `resolved_at` column, resolution RPC, or unresolved-session
index. The existing reviewed functions retain postgres ownership, invoker
security, pinned search paths, and service-only effective execution permissions.
This confirms application/database drift; no customer/payment rows or live
provider scenarios were inspected to establish it. Pre-production still has no
paid users under the owner's statement.

### Recover history, then retain every pending migration

`20260729000000_harden_public_function_acl.sql` was absent from the committed
checkout although its version was already installed. Its recovered contents are
the seven ordered SQL statements from that exact migration-history record, with
statement terminators restored. The main checkout's unrelated uncommitted file
was not used as the repair source. This is history recovery, not a new migration
or permission to edit the hosted ledger. Preserve its original BEGIN/COMMIT and
qualify that historical transaction behavior on fresh replay.

CLI 2.109.1 generated the two forward filenames (timestamps are UTC). Its
`migration new --help`, `migration list --help`, `db push --help`,
`db reset --help`, and `test db --help` were inspected before documenting the
commands below. No SQL was applied during local preparation.

| Version | Responsibility | Expected action on the inspected application database |
| --- | --- | --- |
| `20260713000000` | Authoritative baseline | Already recorded: skip |
| `20260713000100` | July schema reconciliation | Already recorded: skip |
| `20260729000000` | Recovered public-function ACL history | Already recorded: skip |
| `20261127000000` | Reviewed Free resolver/create-job policy | Pending: apply |
| `20261129000000` | Resolution column, claim and resolution RPC | Pending: apply and commit |
| `20261129000100` | Original unresolved-session index | Pending: apply in its own transaction |
| `20261130022403` | Forward billing compatibility contract repair | Apply in its own transaction |
| `20261130022406` | Forward unresolved-session index repair/check | Apply after the contract transaction commits |

The normal runner must see this complete ordered chain. The forward files
deliberately reassert the reviewed November contract; they do not replace those
pending migrations. Never replay the July baseline on the application database,
skip the pending November versions, or mark unexecuted SQL as applied.

The contract repair requires the postgres actor and expected existing ownership
and column shape. It installs the four reviewed function bodies, keeps invoker
security/search paths/service-only permissions, and adds the nullable timestamp
without a default or backfill. It never resolves historical reservations by
guessing and does not rewrite customer, subscription, checkout, job, or payment
rows. Free creation remains limited to 300 active / 1,000 retained jobs.

The separate index file preserves
`(user_id, plan, created_at DESC, id DESC)` and
`status IN ('complete', 'expired') AND resolved_at IS NULL`. An already-correct
index is retained; the catalog postcondition rejects a wrong table, key/order,
predicate, or invalid/unready index rather than treating its name as sufficient.
An unexpected existing object requires a new reviewed correction, not an
automatic drop. Use ordinary CREATE INDEX, never CONCURRENTLY inside a runner
transaction, and never combine the column/contract and index transactions.

### Disposable qualification: separate approval required

Name and explicitly approve the disposable target before running any commands in
this subsection. Never point them at `apxfjggdcybjticrnbpk`. Database credentials
stay in the approved environment/connection mechanism, not command text, chat,
logs, or this document. Do not read .env files or install arbitrary-SQL helpers
on the application database.

For an explicitly approved **local disposable Supabase stack**, these are the
CLI commands for fresh replay, final pgTAP checks, and a separate July-state
upgrade rehearsal:

```text
supabase db reset --local --no-seed
supabase test db --local supabase/tests/authoritative_baseline.test.sql
supabase db reset --local --no-seed --version 20260729000000
supabase db push --local --dry-run
supabase db push --local
supabase migration list --local
supabase test db --local supabase/tests/authoritative_baseline.test.sql
```

The pgTAP file's corrected expectations describe the complete final chain,
including 15 functions, resolved_at, and 17 non-constraint indexes. Run it after
the complete chain and before installing the restricted test-only exec_sql
helper. It is not a July-only schema test. The recovered July ACL preflight also
requires its historical function inventory, so that helper must be absent during
fresh replay. A local stack does not satisfy the trusted workflow's independently
named HTTPS Supabase test-project boundary.

Qualify the actual runner's failure behavior using a disposable scratch copy of
the migration files, retaining hashes of the unmodified release files:

1. After the three November files have been applied, seed a known stale function
   definition in the disposable database only. In the scratch copy, append a
   deliberate SQL exception to the contract repair. Run the normal migration
   runner. Require failure, no contract-repair ledger entry, and unchanged
   pre-attempt function/ACL/column state. Restore the exact release file and
   retry; require its corrected catalog and ledger entry.
2. Use a separate disposable starting state with contract repair
   `20261130022403` committed and index repair `20261130022406` still pending
   (never applied). Do not reuse step 1's completed retry if it also applied the
   index repair. The earlier November migration already creates the index, so
   remove only `public.billing_checkout_sessions_unresolved_user_plan_idx` in
   this disposable state; keep the contract repair and its ledger entry intact.
   Verify the index object is absent and `20261130022406` is pending before
   appending a deliberate exception to the scratch index repair. Run the normal
   runner and require failure, the contract repair's catalog state and ledger
   entry still committed, no index-repair ledger entry, and no partially
   committed new index. Restore the exact index file and retry successfully.
3. Observe transaction/lock boundaries with a separate PostgreSQL connection:
   the column transaction must release its ACCESS EXCLUSIVE lock before the
   index scan. Record the chosen runner version and evidence; separate filenames
   or separate exec_sql RPCs alone do not prove runner transaction behavior.
4. Repeat the clean runner with no pending migrations and verify the final
   catalog and synthetic fixture preservation. Restore scratch files to their
   release hashes. No hosted ledger surgery is part of rollback/retry testing.

Install the restricted exec_sql helper only on the approved disposable integration
project, after clean chain/catalog qualification. Reuse
`migrations.integration.test.js`, `billingMigrations.integration.test.js`, and
`jobsStorageDegradationFinal.integration.test.js`. New A1b/A1c assertions compare
actual installed bodies against the original reviewed November sources and verify
column/index/security metadata. The two new lock-contention cases require a
visible held lock and a genuine waiting claim on a separate backend before
changing the fixture; they have bounded waits and settle requests before cleanup.
They require the disposable helper actor to inspect pg_locks/pg_stat_activity.

Retain the existing provider-reconciliation reservation, durable completion and
expiration, competing-claim, stale-eligibility, Free quota, archive, restore,
locked-row deletion, and authorized export cases. Free/sync-pending states must
not acquire Premium entitlement, restoration, automatic overflow locking, or
broader locked-row deletion. Mock passes do not establish these PostgreSQL claims.
Some existing suites replay historical SQL during setup, so collect the final
runner-installed catalog evidence **before** those suites as well.

The trusted GitHub workflow remains restricted to the exact staging ref and the
`integration-test` environment. It must contain the reviewed repair commit
before its results can qualify this change; publication/merge is a separate
authorization. RUN_DESTRUCTIVE_DB_INTEGRATION must be absent before preflight;
the trusted runner supplies it only to its test child:

```text
node scripts/run-trusted-integration.js --prove-project-ref-refusal
node scripts/run-trusted-integration.js --preflight-only
node scripts/run-trusted-integration.js
```

### Hosted cutover remains separately authorized

After disposable qualification, prepare approval for this exact target, migration
artifact, traffic/worker pause, provider scenarios, observation window, and
compatible-pair recovery. Follow the cutover above: drain in-flight work, keep
unprocessed Stripe deliveries retryable, apply the full pending sequence, verify
the four installed bodies/security boundaries and the column/index, establish
PostgREST schema readiness, confirm every instance/worker uses the compatible
contract, then run approved authenticated/provider-backed smoke scenarios before
resuming traffic. A cache refresh cannot install missing SQL.

If an intermediate migration fails, keep traffic paused and inspect the ledger
and actual catalog. Retry only after understanding which transactions committed;
do not roll back only one side of an incompatible app/database pair. Preserve
unresolved reservations and durable resolution evidence.

Local preparation does not qualify portal/catalog price-policy parity,
PostgREST cache contents, or the deployed abandoned-Checkout-to-Free-create
scenario. The isolated REPL-history documentation correction remains separate.
GATE-1 is OPEN, GATE-5A is UNPASSED, and billing rollout/cutover is unqualified.

## Scope

Phase 2 covers the database layer only:

- `billing_customers`
- `billing_subscriptions`
- `stripe_event_receipts`

Repository baseline note:

- the Phase 2 billing SQL lives in the repo-root tracked `migrations/` folder
- this repo currently includes the billing migrations `005` through `011`
- this covers `005` through `011`, not a full replayable project migration chain
- earlier migrations `001` through `004` were applied outside repo history, so repo-only fresh-schema replay remains unavailable

No API routes, Stripe SDK client code, webhook handling, or entitlement logic were added in this phase.

## What Landed

### Billing Schema

- Added `billing_customers` keyed by `user_id`
- Added `billing_subscriptions` keyed by `user_id`
- Added `stripe_event_receipts` for webhook dedupe / receipt tracking

### Constraints and Timestamps

- `billing_customers.stripe_customer_id` remains nullable to support placeholder rows
- non-null `stripe_customer_id` values are unique
- `billing_subscriptions.status` is constrained to the approved Stripe-facing status set
- Stripe id format checks exist on customer, subscription, and event ids
- `stripe_event_receipts.result` is allowlisted
- `stripe_event_receipts.event_type` is capped at `255`
- `billing_customers.updated_at` and `billing_subscriptions.updated_at` are maintained by a trigger
- `billing_subscriptions.status_changed_at` is database-managed by the additive `009` trigger
- subscription rows now depend on a pre-existing `billing_customers.user_id` row via the additive `008` foreign key

### RLS and ACL Hardening

- all three billing tables use `ENABLE ROW LEVEL SECURITY`
- all three billing tables use `FORCE ROW LEVEL SECURITY`
- `billing_customers` and `billing_subscriptions` allow authenticated users to `SELECT` only their own rows
- authenticated users cannot `INSERT`, `UPDATE`, or `DELETE` billing rows
- `stripe_event_receipts` has no user-facing policies and is service-only from normal clients
- explicit `REVOKE` / `GRANT` statements are part of the table setup

### Trigger Hardening

- `public.touch_billing_updated_at()` is billing-scoped
- the function pins `search_path` to `pg_catalog, public`
- the function uses `SECURITY INVOKER`

## Additive Billing Hardening Follow-up

An additive follow-up migration, `011_billing_concurrency_guards.sql`, now
extends the billing schema with service-role-only RPCs:

- `upsert_billing_subscription_if_newer_or_equal(payload jsonb)`
- `upsert_billing_subscription_authoritative(payload jsonb)`
- `merge_stripe_event_receipt(...)`

Why these RPCs exist:

- stale-event protection and receipt merging are race-sensitive write paths
- moving those decisions into Postgres removes the JS read-check-write window
- the RPCs return explicit JSON outcomes plus the final/current row so JS does
  not need race-sensitive follow-up `SELECT`s

Current service-layer conventions built around those RPCs:

- request-scoped billing reads require an explicit Supabase client
- intentional RLS bypasses go through explicitly named `*Privileged` wrappers
- `trialing` remains forbidden everywhere and must not be reintroduced to local
  constants, DB status checks, or checkout configuration
- unsupported Stripe statuses intentionally log and skip the write as
  `unsupported_status_ignored`

Operational rollout note:

- rollback is the JS/application deploy only; migration `011` is additive and
  may remain in place when no app code calls the functions
- deploy ordering must ensure migration `011` exists before any app code that
  calls the billing RPCs becomes live

## Key Decisions

### `stripe_event_receipts` stays in `public`

This table remains in `public`, but it is locked down with ACLs and no client-facing policies.

Reasoning:

- simpler Phase 3 implementation path with Supabase service-role access
- acceptable surface area because normal clients cannot read or write it
- stronger isolation through a private schema was considered, but deferred to avoid unnecessary access-path complexity in the next phase

### `user_id` is the primary key on `billing_subscriptions`

This schema encodes "at most one subscription row per user" as a hard
database invariant.

Reasoning:

- current product model is a single premium tier with one active
  subscription per user
- makes upsert-by-`user_id` the natural webhook path
- avoids the complexity of resolving "which subscription is current"
  at entitlement-check time

Implications and future-revisit triggers:

- Stripe itself allows multiple concurrent subscriptions per customer;
  this schema does not
- plan-switch races (cancellation of an old subscription and creation
  of a new one arriving out of order) will clobber on `user_id` —
  Phase 3 webhook handlers must guard on `last_stripe_event_created`
  before writing
- if the product later introduces add-ons, seat-based billing, or
  multiple concurrently active plans per user, this PK must be widened
  to `(user_id, stripe_subscription_id)` or moved to
  `stripe_subscription_id` with a lookup index on `user_id`

### `billing_subscriptions` depends on `billing_customers`

Migration `008_billing_subscriptions_customer_fk.sql` adds a foreign key from
`billing_subscriptions.user_id` to `billing_customers.user_id`.

Reasoning:

- keeps user ownership anchored to the local customer mapping table
- prevents orphaned subscription rows that cannot be reconciled back to a known local customer
- makes customer-first creation order an explicit schema invariant rather than a webhook-side convention only

Operational implication:

- service code must ensure a `billing_customers` row exists before inserting or upserting `billing_subscriptions`

### `event_type` cap is `255`

The `255` cap is an operational sanity guardrail, not a primary security boundary.

Reasoning:

- current Stripe event names are far shorter than `255`
- the event catalog evolves over time
- `255` gives headroom while still catching accidental misuse such as writing the wrong data into the column

If Stripe later introduces longer valid event names, widen the constraint rather than treating that as suspicious by default.

### `ON DELETE RESTRICT`

Both billing tables reference `auth.users(id)` with `ON DELETE RESTRICT`.

Reasoning:

- prevents silent deletion of local billing state
- forces deliberate service-side teardown before auth-user deletion
- preserves a stronger operational boundary than `CASCADE`

Required teardown order before deleting an auth user:

1. delete related `billing_subscriptions`
2. delete related `billing_customers`
3. delete the auth user
4. ensure Stripe-side cleanup/archive is handled by service code

## Test Coverage Added

The billing integration suite now verifies:

- local/session migration files `005` through `010` exist in the repo-root `migrations/` folder
- placeholder customer rows with `NULL stripe_customer_id` are accepted
- duplicate non-null customer ids are rejected
- allowed subscription statuses are accepted
- invalid statuses are rejected
- malformed Stripe ids are rejected
- `updated_at` increases on both billing tables
- `status_changed_at` remains stable on non-status updates
- authenticated users can read only their own billing rows
- authenticated users cannot write billing rows
- authenticated users cannot `SELECT`, `INSERT`, `UPDATE`, or `DELETE` `stripe_event_receipts`
- anon clients cannot access billing tables and cannot write `stripe_event_receipts`
- all three tables have `FORCE ROW LEVEL SECURITY`
- `stripe_event_receipts` has no user-facing policies
- the billing trigger function has the expected pinned `search_path`
- the `stripe_event_receipts(processed_at)` index exists
- customer-first insert / teardown ordering is enforced by the `008` foreign key
- `ON DELETE RESTRICT` is enforced
- service-role DML works on the intended billing-table operations
- installed schema shape matches the expected Phase 2 objects

## Validation Result

This section records the original Phase 2 schema-only validation baseline. The
current billing hardening follow-up adds additional RPC integration coverage on
top of that baseline.

Command run:

```powershell
npm test -- --runInBand src/server/db/__tests__/billingMigrations.integration.test.js
```

Final result:

- `1` suite passed
- `26` tests passed
- `0` failed

This validates the live integration database behavior for the local/session
billing migrations, not a full fresh-schema replay from repo state.

## Temporary Test Helper Note

During validation, the integration environment required a temporary `public.exec_sql(text)` RPC so the migration/RLS suites could run catalog queries and replay SQL.

If it is no longer needed, remove it with:

```sql
drop function if exists public.exec_sql(text);
notify pgrst, 'reload schema';
```

This helper should remain test-only infrastructure and should not live in production.

## Known Boundary Of Phase 2

Phase 2 does not prove:

- webhook signature verification
- Stripe event processing logic
- subscription reconciliation logic
- entitlement resolution
- route-level authorization around billing actions
- full project migration replay from repo state (`001` through `011`)

Those belong to later phases.

## Phase 3 Starting Point

In environments where local/session migrations `005` through `011` have already
been applied, Phase 3 can assume:

- billing tables exist and are hardened
- service code can safely treat the database as the local billing state store
- placeholder customer creation flow is supported
- webhook receipt storage has a service-only landing table
- `last_stripe_event_created` and `stripe_event_created` are available for ordering / stale-event guards

Phase 3 should not assume a repo-only fresh-schema replay path exists yet.

Phase 3 should focus on:

- Stripe customer creation / lookup flow
- webhook signature verification
- idempotent webhook handlers
- subscription upsert logic
- stale-event protection using stored timestamps
- app-facing entitlement resolution based on local billing state
