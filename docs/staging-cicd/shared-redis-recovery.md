# Bounded shared Redis recovery

This is implementation preparation, not hosted qualification or authorization to
dispatch either workflow. Gate 1 remains open; Gate 5A remains unpassed. The
continuation amendment (`gate1-preproduction-continuation-amendment.md`), source/WAF
amendment (`gate1-source-waf-evidence-amendment.md`), and historical contracts
(`error-pages-auth-correctness-remediation-plan.md`) retain their authority. These
governing documents are maintained outside Git in the owner's `docs/UIDesign/`
review set. Authorized operators must obtain the approved copies and their
revision/approval evidence from decision owner Will McLaughlin before relying on
them; this checkout does not contain them or replace their approval requirements.
No application source, canonical migration, recovery
library, dependency lockfile or existing trusted-runner command is changed here.

## Approval and provenance boundary

Current roles remain Codex as the read-only reconciliation/review operator and
Will McLaughlin as decision owner. A separate execution decision must explicitly
assign the execution operator and cleanup owner. The implemented policy supports
Will McLaughlin as both, with GitHub login `willmclaughlin03`; this document does
not assign those live roles or approve traffic.

Both workflows refuse execution without a separately approved private
`SHARED_REDIS_RECOVERY_POLICY` GitHub Environment secret. Do not create it under
the local implementation approval. It contains the following strict fields:

| Fields | Contract |
| --- | --- |
| `schemaVersion` | `1`. |
| `policyId`, `targetRevision` | Independent non-secret 32-character lowercase hexadecimal review revisions; never backend identifiers or credential digests. |
| `writerSourceSha`, `recoverySourceSha` | Exact reviewed 40-character Git SHAs. The checkout and authenticated run metadata must agree. |
| `approvedAt`, `expiresAt` | UTC ISO timestamps with at most seven days between them. Execution must be within this window. |
| `decisionOwner`, `cleanupOwner`, `operator` | The explicit names/login above, accepted in the separate execution decision. |
| `prerequisitesReviewed` | Must be true only after the separate Supabase, resource, privacy, suite/skip and execution-readiness review. |
| `targetHistoryVerified` | Must be true only after privately reconciling authorized target/credential provenance and unchanged history through recovery. |
| `logRetentionDays` | Actual separately accepted Actions log retention, 1–90 days. This field is an owner attestation; code does not change or independently inspect that setting. |
| `expectedRedisUrl`, `expectedRedisToken` | Private independent expectations for the existing deployed-app Redis; compared exactly with `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`. The URL must be a canonical lowercase HTTPS origin ending in `.upstash.io`, optionally followed by one `/`. Explicit ports (including default `:443`), URL credentials, other paths, query strings and fragments are rejected. Never copy the values to source, receipts, logs or chat. |

The owner must freeze this record, the selected target and the configuration
history throughout the original run and recovery. Do not reuse a policy/revision
after changing its private contents. Preserve the private approval evidence; the
code verifies the supplied expectations but cannot independently reconstruct
historical secret values or establish that an owner attestation is true. Names,
matching revision labels and terminal GitHub status alone do not prove provenance.
Missing provenance or an unverified configuration transition blocks execution.
No rotation, authentication reset or paid infrastructure is part of this scope.

The private policy is available only to the receipt/supervisor/recovery steps,
not dependency installation or the test child. Test credentials retain their
existing canonical names. No `.env` or credential-store reads are performed.

## Writer lifecycle

Trusted Integration remains manual, staging-only, serial and limited to a
30-minute integration job. Its sequence remains wrong-project refusal proof,
normal preflight, dependency installation, then the full trusted runner. After
installation and before any test writer, the new preparation step:

1. Verifies the repository, workflow ID/path, source SHA, run/attempt, operator,
   staging branch and current job through authenticated GitHub metadata.
2. Rejects reruns and another integration dispatch in the approval window.
3. Writes and durably uploads the versioned start receipt. It includes the
   reviewed contract digest, run/attempt and opaque review revisions, never keys
   or target/credential values.
4. Uses a custom shell to validate the exact unchanged
   `node scripts/run-trusted-integration.js` command. It takes an atomic local
   process claim and a permanent dispatch marker before launching that runner in
   a separate Linux process group. Npm/Jest remain serial within that group.

The supervisor requires both leader exit and a kernel observation that the
owned group is absent. Remaining descendants, cancellation, the deadline at
25 minutes after the authenticated integration job start, or excessive child
output cause group termination. Setup, metadata checks and start-evidence upload
consume that same budget; an elapsed deadline prevents child launch. The remaining
five minutes of the 30-minute job cover shutdown and both two-minute evidence
uploads. Missing, malformed or future job-start metadata blocks launch. Stop observation is
bounded to five seconds after cancellation; elapsed time itself is never proof.
The reviewed source must not detach test writers from that group. A source or
process-model change requires applicability review.

Only verified group absence creates `stop.json`. The stop receipt is uploaded
with `always()` when possible. A killed supervisor, missing receipt, failed
upload, inaccessible history or unverifiable process state blocks automatic
recovery. This implementation has no override that converts a completed/cancelled
workflow into writer-stop proof. Such a case returns for a separately approved
termination-evidence/correction method; no retry, reset or wider cleanup follows.

Raw child stdout/stderr is discarded while streaming. At most 1 MiB is processed;
only valid numeric Jest aggregate totals are retained in `test-counts.json`.
Missing totals are missing evidence, not invented zero counts. Child failures
still fail the job, but detailed provider assertions are deliberately not uploaded.
Receipt creation does not qualify the integration run.

The private approval deadline also cancels the supervisor or recovery transport;
starting just before expiry does not extend the approved window.

## Independent recovery

The recovery workflow is manual and staging-only. Inputs identify the original
Trusted Integration run and exact attempt. It checks out the approved recovery
source, never executable content from an artifact or an arbitrary old ref.

Before dispatching recovery, `.github/workflows/redis-recovery.yml` must exist on
the default branch, `main`, so GitHub can accept its manual dispatch. Continue to
target `staging` (`refs/heads/staging`) for the recovery run. This prerequisite
gates recovery dispatch only; it is not a prerequisite for the writer run.

Both workflows use the same repository concurrency group,
`integration-test-infrastructure`, with `cancel-in-progress: false`. Atomic
exclusive file creation additionally excludes separate Node processes on the
runner. Neither protection is the library's in-memory duplicate-owner registry.
All authorized writers/recovery invocations must use these workflows; local
credentialed execution and hand-built GitHub metadata are prohibited.

Recovery authenticates both run identities and all original job termination
states. It checks the original start/stop artifact owners, names, sizes and source
SHA before pinned download actions retrieve them. Strict receipt schemas bind
the repository/workflow/source/run/attempt, namespace version, contract digest and
approved revisions. Absent or conflicting evidence stops before Redis traffic.

The process also checks the complete bounded recovery history since the original
started. Any other recovery run in that window is consumed/unknown and blocks
another attempt, even if it never uploaded a receipt. This conservative rule can
block unrelated overlapping recovery; it never authorizes retries. Preserve run
history and receipts for the entire approval window. Deleting history/artifacts,
expiry, truncation or loss of access invalidates readiness; it is not permission
to reconstruct evidence or run again.

Before Redis I/O, a claim identifying the original and recovery attempts is
uploaded durably. The execute step repeats metadata/receipt/provenance checks,
verifies that claim exists, acquires the process lock, and writes an exclusive
local dispatch marker. Repeated execution cannot reuse it. Native HTTPS fetch
uses no SDK retries, refuses redirects, binds the selected URL/token, decodes
bounded JSON, and observes cancellation. Only the unchanged recovery library
enumerates the reserved slots and issues DEL/EXISTS batches.

Local process absence does not establish settlement of remote requests. Every
independent recovery here passes `remoteOutcome: ambiguous` to the library. Even
128 verified-absent slots per suite retain `unsettled_remote_outcome`; the workflow
returns a nonzero result and reports `originalRunQualified: false`. Later absence
does not relabel the original run as passed or prove a timed-out write cannot
arrive later. Cancellation stops further sends; late results never upgrade it.
Approval expiry records the static `policy_expired` reason and prevents starting
further suites while retaining all counts already verified. A Redis failure before
expiry remains unverified cleanup, without an expiry reason. The transport also
rechecks the approval deadline immediately before each fetch dispatch.

## Frozen ceilings, evidence and stop conditions

| Boundary | Ceiling |
| --- | --- |
| Normal guarded Redis traffic | 1,500 requests, up to 24 teardown requests, 384 reserved slots across three suites. |
| Independent Redis recovery | Eight requests per suite; 24 across three suites; 32 commands per batch; 8 KiB body; 1.5-second request timeout; 30-second budget per suite. |
| Redis response decode | 8 KiB per response; no automatic retry. |
| GitHub metadata per CLI phase | 24 reads, five seconds per read, 120 seconds total; 512 KiB per response; one complete page below 100 entries. |
| Retained receipt/artifact | 4 KiB per JSON receipt; 16 KiB maximum attributed artifact archive; exactly named files only. |
| Recovery job | Ten minutes including installation, metadata, downloads and uploads. |
| Sanitized artifacts | Seven days; no overwrite. Run history and accepted log retention must cover the execution/recovery window. |

These are transport/resource bounds, not provider billing units or a complete
Supabase budget. No automatic rerun, limit increase, infrastructure repair,
credential rotation, scan, key journal, rollback or Supabase cleanup is included.
Metadata failures stop before recovery. During the approved cleanup pass, the
existing library attempts its remaining bounded batches and retains every failure.
Cancellation or exhaustion stops further eligible dispatch; every result is reviewed.

The start, stop, claim, test-count and recovery-result records contain only
approved source/workflow attribution, opaque review revisions, booleans, counts,
timestamps and static outcome labels. Raw provider replies, cookies, target URLs,
credentials, fixture/backend/customer/payment IDs and Redis keys are excluded.
Do not upload directories, raw child output or environment inventories with values.

## Remaining prerequisites and evidence limits

Before any live proposal, resolve dedicated disposable Supabase A/B ownership,
a separate profile Auth user, independent cancellation/ambiguous-creation cleanup,
restricted `exec_sql` installation/removal and its 19 checks, missing attributable
error-level lint and empty public-schema diff, pre/post catalog preservation, and
the full fixture/request/storage/retry/free-plan budget. The 20-file workflow
includes the 1,001-row pagination case. The completed PostgreSQL qualification,
accepted Retry phases and 72/72 fresh/upgrade/final pgTAP remain preserved; no reset
or migration-qualification replay is selected.

Freeze expected suites and explicit skips before execution. Trusted slot mode
still skips the SQL-injection-style, null-byte and Unicode original-key provider
cases. Separate bounded qualification is required to close those byte-behavior
claims; local opaque-key paths do not establish hosted coverage.

Offline tests cover wrong identities/version/target, incomplete metadata, active
writers, process exclusion, duplicate attempts, missing stop/upload evidence,
cancellation/late responses, transport bounds and sanitized output. Native POSIX
group verification is a Linux-only synthetic subprocess test; a Windows skip is
not a Linux or hosted pass. Existing lockfile-installed CI evidence remains
separate from local tests using main-checkout dependencies.

Publication, policy provisioning, a Trusted Integration dispatch, recovery traffic
and any P5 runtime observation each retain their separate approval boundaries.
The middleware/runtime ledger and Supabase prerequisites remain open. The custom
six-case runtime harness, artifact scanner and later Stripe work stay parked.

The repository's existing `scripts/*` ignore rule covers the new CLI. When a PR
push is separately approved, explicitly include `scripts/run-shared-redis-recovery.js`
with terminal `git add -f`; do not broaden `.gitignore` or omit the executable.
Update both required change logs only for that publication scope.
