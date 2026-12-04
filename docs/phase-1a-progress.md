# Phase 1A implementation progress

This change is incomplete and is not security approval. The previous job's retained worktree was not accessible through the authorized workspace, per the research artifact; none of its uncommitted changes is assumed present. The source revision does include the seven-file partial implementation described in the request.

This continuation adds cross-connection SQLite data-version cache invalidation for device and secret caches, transaction-wrapped `put` read/modify/write, structural redaction, Agy admin/host/YOLO turn checks, CLI compaction rejection, privileged shared agent configuration and worker checks, a git config sandbox mount, response header filtering for deployment proxies, service-worker script rejection, and bounds on legacy route uploads. These are partial defenses, not verification of the full inventory. New tests cover device cache invalidation through a second SQLite connection, redaction of escaped secrets, and Agy user eligibility. Existing tests also exercise redaction.

Still required: comprehensive validation of every item in the request; worker write/eventBus synchronization and multi-process regressions; complete Agy runtime boundary and compaction checks; action/resume confused-deputy protection; active SSE revocation; preview routing isolation and WebSocket Origin checks; full fail-closed visibility, Host and proxy configuration, error handling and all listed redaction surfaces; embedded git remote credentials; robust upload MIME/size validation; and regression tests across all changes, including race and Docker integration tests. The research artifact's MCP timeout, checkout concurrency, and transaction callback questions also remain unresolved. The current untracked-file diff containment uses separate path operations and needs review for symlink replacement races. The provider security contract has changed and existing tests need updating to test explicit denial as well as authorized host/YOLO behavior.

Checks in this continuation: `npm run build` passed (Vite reports a large chunk warning). Focused `tests/backend-foundations.test.ts` and `tests/core.test.ts` passed after fixing raw secret matching. A prior full `ORCHESTRA_TEST_CONCURRENCY=2 npm test` run had 354 passes, 8 failures out of 368; two redaction failures were subsequently fixed and focused tests passed, while six Agy tests relied on the former permissive behavior and need deliberate updates and revalidation. Full suite has not been rerun after those fixes. Independent review remains required. Do not merge.

## Further continuation

Added fail-closed orphan change notification/state filtering (retaining administrator visibility for global resources); search redacts entire source strings before extracting snippets, preventing partial-secret leaks; same-process user/device changes now immediately close both SSE streams and job streams verify device ownership. Cross-process SSE revocation still relies on heartbeat because store change events are process-local. Job actions now require administrator rights for system/host-terminal/deployment jobs and for actions on other administrators' jobs, and check provider usability both for the actor and the identity that executes the job. Agent job resumption applies similar checks and rejects missing/pruned mutating worktrees. This does not yet unify route and agent pipeline reactivation or address all possible action/identity transitions. Added regression tests for privileged job action denial, invalid provider and orphan notifications; SSE, agent-resume, and search need dedicated regressions and independent review.

Checks in this continuation: `npm ci` installed dependencies and reported 7 vulnerabilities (1 moderate, 3 high, 3 critical); no audit remediation was attempted. `npm run build` passed with a Vite large-chunk warning. `ORCHESTRA_TEST_CONCURRENCY=2 npm test` before the global-resource adjustment had 357 passes, 8 failures, 6 skips (371 tests). Six failures involved pre-existing Agy eligibility assumptions, one maintenance test resumed a review job without an available provider (now rejected), and one global-resource state test was affected by this continuation and was addressed afterward but still requires rerun. The full security inventory, cross-process consistency, remaining redaction and proxy isolation, targeted coverage, and independent review remain open; do not merge.

After the global-resource adjustment, `npm run build` passed again, focused `tests/hardening.test.ts` and `tests/protocol-efficiency.test.ts` passed (19/19), and the full configured suite had 358 passes, 7 failures, 6 skips (371 tests). The remaining failures are the six Agy tests and the maintenance test described above; they need investigation and deliberate fixture/expectation changes rather than assuming all are obsolete.

## Error-boundary continuation

`src/server/app.ts` now returns a generic 500 for unclassified errors and 5xx failures rather than exposing internal exception messages, while preserving explicit 4xx statuses and redacting their messages and Zod validation messages. `tests/error-boundary.test.ts` exercises generic unexpected failures and redaction of a stored provider secret in an explicit client error. This deliberately exposes a compatibility gap: many existing routes use plain `Error` for expected validation/domain failures. They now return 500 rather than the previous 400; each such error must be classified at its origin with an appropriate explicit status, rather than reverting to a blanket 400 or exposing raw exceptions. The test suite also has older Agy/provider failures already recorded above. Do not treat this partial change as ready to merge.

Checks: `npm ci` completed; `NODE_ENV=test npx tsx --test tests/error-boundary.test.ts` passed (1/1); `npm run build` passed with a Vite large-chunk warning. `ORCHESTRA_TEST_CONCURRENCY=2 npm test` failed: 337 passed, 29 failed, 6 skipped (372 total), including numerous new expected-domain-error 500 regressions and the previously recorded provider/Agy failures. The full requested inventory and independent review remain outstanding. Host-header origin poisoning, trust-proxy configuration, cross-process SSE/event consistency, deployment origin isolation, Git credential retention, and symlink replacement races remain important unresolved risks; prior worktree remains inaccessible through authorized tooling. No merge was performed.

## Log-redaction continuation

Redact known stored secrets at the check-log endpoint and in job/change check projections, the deployment/preview log endpoints (including startup errors), self release log/status responses, external operation log response, and provider-login error response. Check, release and external operation log ETags are calculated from the redacted content and marked private/no-cache, preserving conditional requests while avoiding a stale validator when the redaction result changes. A regression verifies check log, job check projection, and deployment startup-error log with a stored provider secret; the existing lazy-check-log conditional request test also passes. This is not a complete audit of every path that can expose logs or credentials: unknown/unregistered secrets, other response projections, cached projections and repos.source credential handling still require review.

Checks: `npm ci` succeeded. The focused redaction and lazy-check-log tests passed (2/2); `npm run build` passed with a Vite large-chunk warning. Before the final job-detail check-redaction change, `ORCHESTRA_TEST_CONCURRENCY=2 npm test` reported 338 passed, 29 failed and 6 skipped (373 total), consistent in count with the previously documented error-boundary and Agy/provider failures; the full suite has not been rerun after that final change. The previously documented outstanding inventory, compatibility failures, cross-process consistency, independent review, research targets and inaccessible retained worktree remain unresolved. Do not merge.

## Origin, proxy and remote URL continuation

`src/server/routes/context.ts` now refuses to derive invitation/preview origins from non-loopback Host headers when `RELAY_BASE_URL`/`ORCHESTRA_BASE_URL` is unset. Invitation origin validation precedes issuance, so an invalid Host cannot create an orphaned token. Remote installations must configure the public base URL; four existing deployment/preview tests using non-loopback Host headers without a configured base now fail and need intentional fixture/expectation updates. This is a compatibility change, not validation of arbitrary Host values. Explicit base URLs are trusted operator configuration.

`src/server/app.ts` accepts a comma-separated `ORCHESTRA_TRUST_PROXY`/`RELAY_TRUST_PROXY` list of proxy IP addresses/CIDRs. It is empty by default; administrators must configure only trusted proxies that overwrite forwarding headers. Focused tests verify trusted and untrusted forwarding behavior and separate redeem rate-limit buckets. This does not solve cross-process rate-limit coordination.

`src/server/git.ts` rejects embedded HTTP URL userinfo, SSH passwords, queries and fragments before imports or remote updates; use a credential helper or SSH key instead. This prevents new credentials of those forms being persisted in repository source or Git remote config. It does not scrub pre-existing records/configs, URL-like values in other transports, logs or credentials supplied through other mechanisms; repository-source response redaction and safe migration of existing data remain open. The Docker bind-mask remains unverified in a Docker integration test.

Checks in this continuation: `npm ci` succeeded; `NODE_ENV=test npx tsx --test tests/phase-1a-origin.test.ts` passed 5/5, including malicious Host without token issuance, proxy trust, redeem rate limiting and remote credential rejection. `npm run build` passed with a Vite large-chunk warning. `ORCHESTRA_TEST_CONCURRENCY=2 npm test` before the last two focused tests reported 337 passed, 33 failed, 6 skipped (376 total); four new deployment/preview failures reflect the intentional Host policy, while the other failures require investigation and include previously documented error-status and Agy compatibility gaps. Full suite has not been rerun after adding those two tests. The security inventory, independent review, cross-process consistency, SSE revocation, preview isolation, research targets and other previously documented gaps remain open. Do not merge.

## Preview routing continuation

Removed the process-global recent-path-to-deployment map: nested root-relative requests now use the request's active deployment cookie and still require an independently valid grant, rather than allowing a different deployment's identical asset path to select the target. Referer-based routing accepts only a referer from the configured dashboard origin (or a literal loopback origin when unconfigured). WebSocket upgrades on both ingress servers now require a browser Origin matching the configured dashboard or isolated preview origin respectively, with a literal-loopback-only fallback when unconfigured; missing Origin is rejected. This is a compatibility change for non-browser WebSocket clients. Same-origin preview opt-in remains inherently unsafe for untrusted application content; removal of the shared map does not provide complete origin isolation. The new origin checks require public base/preview URL configuration for remote proxy deployments. Origin unit tests and an HTTP regression with two simultaneously authorized deployments pass; actual WebSocket handshake coverage for both ingress servers and a wider isolation review remain outstanding.

Checks in this continuation: `npm ci` succeeded; focused origin tests passed 6/6, focused deployment routing tests passed 2/2 (and the updated routing regression passed again), and `npm run build` passed with the existing Vite chunk warning. The full `ORCHESTRA_TEST_CONCURRENCY=2 npm test` before the final referer adjustment and final test addition reported 340 passed, 33 failed, 6 skipped (379 tests); failures remain across the previously documented error-status, Agy/provider, and origin compatibility gaps. The suite has not been rerun after the final adjustment. All previous outstanding inventory, independent review, research targets and unavailable prior worktree limitations remain. Do not merge.

## WebSocket and domain-error continuation

Added real TCP WebSocket upgrade regressions for both dashboard and isolated deployment ingress: a valid grant and configured matching Origin reach an upstream server and receive a valid 101/Sec-WebSocket-Accept; an evil Origin, absent Origin, or absent grant is rejected before the upstream sees an upgrade. This covers handshakes, not bidirectional WebSocket frames, TLS termination, or a full browser. Explicitly classified unavailable project agents and missing required job prompts as 400 errors at their validation sites, without reverting the fail-closed generic error handler. The existing session API tests exercise both cases and pass.

Checks: `NODE_ENV=test npx tsx --test tests/phase-1a-origin.test.ts` passed 7/7; `NODE_ENV=test npx tsx --test tests/sessions.test.ts` passed 7/7; `npm run build` passed with the existing Vite chunk warning. `ORCHESTRA_TEST_CONCURRENCY=2 npm test` reported 343 passed, 32 failed, 6 skipped (381 total), after classifying the two validation errors; the handshake test was subsequently strengthened to check Sec-WebSocket-Accept and passed in isolation, but the full suite was not repeated after that test-only change. Failures still include unclassified expected domain errors, Agy authorization/fixture mismatches, Host-policy fixture mismatches, and other cases that need individual investigation. The security inventory and research targets, cross-process consistency, independent review, unavailable prior worktree and other gaps recorded above remain open. No merge or security approval.

## Untracked diff containment continuation

The earlier untracked-file check resolved a parent and then performed separate pathname operations, allowing a concurrent worktree process to replace the checked parent or final regular file with a symlink before the read. `src/server/jobs.ts` now pins the canonical root and each parent directory with no-follow directory descriptors, reads through Linux `/proc/self/fd`, opens regular files with `O_NOFOLLOW|O_NONBLOCK`, rechecks their type and hardlink count with `fstat`, and limits the actual bytes read even if a file grows after inspection. Final-component symlinks are read as link text, not dereferenced; symlinked parents, special files, hardlinks, and escaping path components are rejected. This deliberately rejects symlinked parent directories and hardlinked untracked files even if they point inside the workspace. It relies on Linux `/proc`, as the existing workspace file tools do; filesystem adversarial rename/hardlink scenarios and non-Linux behavior need further independent review. This does not address other diff, Git, or workspace paths.

`tests/job-diff-containment.test.ts` exercises a real Git job diff with an outside-pointing symlink, plus ordinary and oversized files, symlinked parents, a hardlink, FIFO, and traversal; it does not simulate concurrent rename races. Focused test passed 1/1. After this change `npm run build` passed (existing Vite chunk warning), and `ORCHESTRA_TEST_CONCURRENCY=2 npm test` reported 344 passed, 32 failed, 6 skipped (382 tests); the same 32 pre-existing failing tests remain documented above. `npm ci` reported 7 dependency vulnerabilities (1 moderate, 3 high, 3 critical); no permission or dependency changes were made to remediate them. All previously documented unfinished security inventory, cross-process consistency, compatibility regressions, research targets and independent review remain open; this is not security approval and must not be merged as complete.

## Synchronous transaction guard continuation

The research identified a preventive API hazard: SQLite `transaction` commits synchronously, so an asynchronous callback would previously commit before settling. `src/server/store.ts` now rejects native async callbacks before invoking them and rolls back callbacks that return a thenable, including in nested savepoints. `tests/backend-foundations.test.ts` checks that an async callback is not invoked, thenable-returning writes are rolled back, nested transactions remain usable, and rolled-back change events are not emitted. This is misuse detection, not cancellation: an ordinary callback that starts asynchronous work before returning a promise can still perform side effects after rollback; callers must not start async work within transactions. No existing async transaction call was established by the original research.

Checks in this continuation: `npm ci` completed; focused `tests/backend-foundations.test.ts` passed 10/10; `npm run build` passed with the existing large-chunk warning; `ORCHESTRA_TEST_CONCURRENCY=2 npm test` reported 345 passed, 32 failed, 6 skipped (383 total). The failures remain across the previously documented validation/status, provider/Agy and preview origin compatibility areas and require case-by-case investigation; no claim is made that every failure has the same root cause. The Phase 1A inventory, cross-process consistency, MCP timeout/checkout research, targeted coverage and independent security review remain incomplete. The retained prior worktree was not accessed or modified. Do not merge.

## MCP timeout continuation

The pinned `@earendil-works/pi-mcp` 1.5.2 SDK has a per-request timeout (30 seconds by default), sends `notifications/cancelled` on timeout and aborts its pending transport send; the former outer 120-second `Promise.race` did not control that timeout. `src/server/mcp.ts` now specifies 120 seconds for tool calls, uses SDK cancellation, marks the session unusable on timeout, initiates connection teardown, and warns that the outcome is unknown and must be checked before retrying. Concurrent calls interrupted by quarantine are also reported as potentially uncertain. This is not a guarantee of remote cancellation or exactly-once execution: a server can ignore cancellation, side effects may complete later, and a fresh session or another process can retry. Transport failures other than timeout can also have uncertain outcomes and need further investigation.

`tests/mcp-and-tools.test.ts` uses a controlled in-memory MCP transport to verify a normal call, cancellation notification, session quarantine and close, and a delayed side effect despite cancellation. It does not test a real external MCP server or concurrent interrupted calls. The full MCP suite passed 5/5. `npm run build` passed with the existing Vite chunk warning. `ORCHESTRA_TEST_CONCURRENCY=2 npm test` reported 346 passed, 32 failed, 6 skipped (384 total), before the final concurrent-call error-message adjustment; the failures remain unresolved and span the previously documented error-status, provider/Agy, and preview compatibility areas. `npm ci` reported 7 dependency vulnerabilities (1 moderate, 3 high, 3 critical), not remediated. Checkout cross-process races and the broader Phase 1A inventory and independent review remain open; this is not security approval, do not merge.

## Compatibility and checkout continuation

The full suite at the start of this continuation reproduced 32 failures (347 passed, 6 skipped, 385 total). Expected validation/domain errors were explicitly classified at their sources in access, project, repo, job and change routes, admin actions, invite redemption, deployments, knowledge, diff and pipeline code. Unexpected exceptions still return a generic 500; no broad error-message allowlist or blanket 400 was added. Existing focused API and error-boundary tests passed 31/31. A subsequent build passed, and the full suite reported 361 passed, 18 failed, 6 skipped (385 total). Each test stops at its first failing assertion, so fixing a first failure may reveal further failures.

Remaining failures in that run, requiring individual investigation rather than assuming old fixtures are wrong:
- Agy: `tests/agy-bridge.test.ts` (three tests at lines 100, 314 and 406), `tests/project-assistant-orchestration.test.ts:317`, `tests/workspace-unification.test.ts:1201`, `tests/workspace.test.ts:1012`. Several now violate the administrator/host/YOLO policy; preserve denial coverage and use authorized fixtures for positive paths. The 404 at `tests/workspace.test.ts:1097` and 500 at `tests/workspace-unification.test.ts:1299` need investigation.
- Preview/origin: `tests/deployments.test.ts:136` and `tests/previews-ingress.test.ts:93`, `:134`, `:244`, `:269`. Two expect a preview-URL error but fail first on missing trusted base URL; two get 400 instead of 200; one asset assertion fails. Configure trusted fixture origins as appropriate and independently investigate asset routing; do not loosen host/origin checks.
- Other compatibility: `tests/core.test.ts:32` (500 vs 400 merge gate), `tests/core.test.ts:142` (self-repository deletion at line 177), `tests/hardening.test.ts:133` (MCP URL validation at line 143), `tests/hardening.test.ts:265` (extension action validation at line 275), `tests/project-page-api.test.ts:113` (scope path validation at line 171), and `tests/project-page-api.test.ts:398` (self-repository source update at line 404). Classify expected failures at their validation sites, retaining generic unexpected errors.
- `tests/maintenance.test.ts:836`: line 933 now returns 400 for unavailable provider when resuming a read-only review job. Supply a genuinely usable provider if appropriate and verify the actor/execution identity constraints; do not bypass provider checks.

The checkout research target was partially addressed: independent processes can race to clone; a successful loser now accepts only an `EEXIST`/`ENOTEMPTY` publication collision with a directory containing `.git`, and removes its temporary clone in `finally`. A deterministic two-process Git-wrapper barrier regression forces both clones to finish before publishing and verifies success, failed-clone cleanup and rejection of an invalid nonempty destination. This relies on same-filesystem POSIX directory-rename behavior; a pre-existing empty directory can be replaced. Abrupt process termination can leave `.initializing-*` directories; no stale cleanup/recovery policy is implemented, because deleting another live process's clone is unsafe. This does not serialize subsequent checkout mutations or establish full multi-process support. During initial testing, two processes simultaneously initializing a fresh shared SQLite data directory produced `Error: database is locked` at `src/server/store.ts:18`; the checkout test uses separate databases and a shared checkout to isolate the filesystem race. Shared-DB startup concurrency needs separate reproduction and resolution.

### Inventory handoff (not security approval)

These are status notes based on the request and previous continuations, not a claim that every vulnerability was independently verified or fixed:
1. Owner invite/device guard and no-store: implemented previously; complete targeted negative and cache-header verification remains needed.
2. Agy/CLI: admin host YOLO checks and compaction rejection implemented previously; audit all bridge/runtime entry points and repair authorized and denied-path tests.
3. `start_job`: allowlist implemented previously; audit runtime validation and payload construction through worker/queue; add adversarial tests.
4. Untracked diff containment: descriptor-based Linux containment and focused tests implemented previously; concurrent rename/hardlink threat review and portability remain open.
5. Store concurrency: data-version cache invalidation and transactional `put` implemented previously; worker IPC/eventBus consistency, cross-process SSE behavior and shared-DB startup lock remain open.
6. Queued read-only jobs: prior code changes need adversarial repeated/concurrent scheduler verification, including cross-process behavior.
7. Job action/resume: prior checks are partial; unify pipeline reactivation and validate all actor/author/connection transitions with targeted tests.
8. Shared agents: prior restrictions implemented; verify POST/PATCH enum and worker enforcement with bypass tests.
9. MCP cwd: prior dedicated directory implementation needs stdio integration coverage and review; timeout quarantine does not guarantee cancellation or exactly-once execution.
10. Docker Git config: mask and new URL validation implemented; Docker integration and safe treatment of existing embedded credentials remain open.
11. SSE revocation: same-process closure previously implemented; cross-process immediate revocation remains open.
12. Preview isolation: header filtering, service worker rejection and Origin checks implemented; finish compatibility and isolation review, especially same-origin opt-in and grant routing.
13. Visibility, errors, Host/proxy, uploads and redaction: partial fixes implemented; finish domain-error compatibility, audit every projection and legacy `repos.source`, complete MIME/size tests and cross-process rate-limit/visibility tests.

The retained previous worktree remains inaccessible using authorized workspace tooling and was not modified. Dependency audit reported 7 vulnerabilities on installation; no dependency or permission changes were made. Independent security review and passing full checks remain mandatory. Do not merge.

## Domain-error compatibility continuation

Classified specific expected client errors at their validation sites: stale merge revisions, invalid or missing local repository locations, self-repository source changes/deletion, missing MCP transport configuration, invalid/deleted subproject mappings, extension digest mismatch and cancellation of an already finished job. Missing local paths are classified only for ENOENT/ENOTDIR; unexpected filesystem failures still propagate to the generic 500 boundary. Existing endpoint assertions cover these cases, and the error-boundary regression still passes. No blanket conversion of internal errors to 400 was added. This is compatibility work, not completion of the security inventory; in particular a non-Git repository source still returns 500 and needs careful classification without leaking Git output.

Checks: `npm ci` reported 7 vulnerabilities (1 moderate, 3 high, 3 critical); no audit remediation or permission changes. `npm run build` passed with the existing Vite chunk warning. Focused `tests/error-boundary.test.ts`, `tests/core.test.ts` and `tests/hardening.test.ts` passed 44/44. `ORCHESTRA_TEST_CONCURRENCY=2 npm test` reported 366 passed, 13 failed, 6 skipped (385 total). Remaining failures include Agy bridge/authorized fixture tests, preview origin compatibility and ingress tests, pruned read-only job resumption, and the non-Git source update; each needs investigation, as earlier failed assertions may mask further failures. Previous security inventory gaps, cross-process consistency, independent review and retained-worktree accessibility limitations remain unresolved. Do not merge or treat this as security approval.

## Owner-guard regression and local source validation continuation

Added an endpoint regression proving that an admin cannot issue an invite for another owner or revoke that owner's device, neither denied action changes the corresponding store data, an owner can perform both operations, and invite/redeem responses (including the denied invite) carry `Cache-Control: no-store`. This covers same-process HTTP behavior, not cross-process revocation or active stream closure.

For repository source updates, a local `git ls-remote` normal nonzero exit is now a generic 400 (`Unable to access local repository`) without exposing Git stderr or the local path; spawn failures, timeouts, output overflow, signal termination, and remote failures are not reclassified. A normal nonzero exit can also indicate a local access or Git configuration problem rather than an invalid repository. The endpoint test checks both the sanitized response and that the stored source is unchanged before exercising a valid update.

Checks: focused `tests/project-page-api.test.ts` passed 3/3 and `tests/hardening.test.ts` passed 13/13. `npm run build` passed with the existing Vite chunk warning. `ORCHESTRA_TEST_CONCURRENCY=2 npm test` reported 368 passed, 12 failed, 6 skipped (386 total); the remaining failures are three Agy bridge tests, deployment-link/preview and ingress tests (five), pruned read-only job resumption, project-assistant Agy orchestration, workspace-unification Agy result, and workspace Agy discovery. They require individual investigation, including fixture assumptions and potential real regressions; no security policy was loosened to satisfy them. The inventory handoff and earlier documented cross-process, redaction, isolation, Docker, portability, test coverage, and independent-review gaps remain open. The inaccessible retained worktree was not touched. Do not merge or treat this as security approval.

## Compatibility fixture continuation

Investigated the 12 reported failures individually. Agy positive-path fixtures now explicitly use administrator host/YOLO sessions; the operator bridge test asserts denial, and the workspace discovery test asserts operators cannot access Agy even when project-shared. A manual-mode Agy turn is now classified as 403 at turn start rather than an unexpected 500; an endpoint regression verifies that denial. The project assistant and child bridge tests continue to exercise their separate tool guidance under authorized settings. Preview link fixtures configure the trusted dashboard origin rather than relying on an untrusted Host; the isolated WebSocket test supplies its actual Origin. The same-origin asset test's Referer now matches its configured dashboard origin. The pruned-review resume fixture supplies an owner-accessible connected provider record; it tests worktree recreation, not successful provider inference.

Checks in this continuation: `npm ci` succeeded and reported 7 dependency vulnerabilities (1 moderate, 3 high, 3 critical), not remediated. Focused affected suites passed (65/66 before the WebSocket Origin fixture correction; then the four affected suites passed 31/31). `npm run build` passed with the existing Vite chunk-size warning. `ORCHESTRA_TEST_CONCURRENCY=2 npm test` passed: 380 passed, 0 failed, 6 skipped (386 total). Passing tests do not establish security completeness. The inventory handoff above remains open, notably worker write/event consistency and cross-process revocation, action/resume identity and pipeline review, Agy entry-point audit, runtime allowlist adversarial coverage, Docker integration and legacy credentials, and independent review. The previous retained worktree remains inaccessible and was not modified. No merge or security approval.

## Cross-process revocation and allowlist continuation

`/api/stream` and `/api/jobs/:id/events` now recheck user/device authorization every second even when an idle stream receives no process-local change notification. A failed periodic authorization check closes the stream. Job event replay also rechecks access before sending each stored event and before the ready event. A real HTTP regression opens both streams, commits a device deletion or user disable from a separate Node process using SQLite, and observes stream closure without a local event notification. This is bounded polling, **not immediate cross-process revocation**: data already delivered cannot be recalled, a commit can occur between a check and a write, and a blocked event loop or database can delay checks. It adds periodic SQLite reads per open stream. Other SSE routes and cross-process project permission changes need a complete audit; process-local eventBus, revision propagation, and worker event delivery are not fixed by this polling.

Added adversarial direct runtime `start_job` tool calls with injected author, connection, model, status, path, deployment, lineage and prototype keys, invalid kind and type values; each rejects without creating a job or pipeline. Existing positive self-job tests still pass. This does not establish coverage of every argument combination or every other job creation entry point.

Checks: `npm ci` completed (reported 7 dependency vulnerabilities: 1 moderate, 3 high, 3 critical; no remediation or permission changes). Focused `tests/protocol-efficiency.test.ts` and `tests/orchestration-tools.test.ts` passed 14/14; `npm run build` passed with the existing Vite chunk warning; `ORCHESTRA_TEST_CONCURRENCY=2 npm test` passed 381, failed 0, skipped 6 (387 total). The inventory handoff and earlier documented risks remain open, particularly worker/revision consistency, truly immediate cross-process revocation, action/resume identity and pipeline reactivation, Agy entry points, preview isolation, existing credential handling, Docker/containment portability, and independent security review. No merge or security approval.

## Job action identity and pipeline continuation

A shared job-action policy now protects both HTTP actions and job configuration, as well as agent-tool resumption. It requires administrator access for system/deployment jobs, host-terminal tools recorded on either the job or its agent, jobs belonging to a different administrator, and jobs whose author record is missing. This closes a configuration bypass and a gap where the worker uses a job's own tool snapshot rather than the current agent definition. The policy intentionally also restricts harmless metadata edits on protected jobs. It does not by itself establish authorization for every job operation or eliminate revocation races in signals sent to an already-running worker.

HTTP resume/approval now reactivates the current paused/blocked pipeline using the same evidence-pruning helper as agent resume, in the same SQLite transaction as queueing. Both paths recheck the job status, protected identity and provider access inside the transaction. Tests cover operator denial for protected configuration/action, snapshot tools and missing authors, and HTTP pipeline reactivation; existing agent-job tests pass. Tests do not simulate adversarial concurrent demotion, pipeline edits, worker signaling, or all actor/author/provider combinations. The transaction does not fix process-local eventBus delivery of worker writes.

Checks: `npm ci` completed (the npm audit log reports 7 vulnerabilities: 1 moderate, 3 high, 3 critical; not remediated). Focused `tests/hardening.test.ts` and `tests/agent-jobs.test.ts` passed 23/23 before the final transactional rechecks; the subsequent `npm run build` passed with the existing Vite chunk warning, and `ORCHESTRA_TEST_CONCURRENCY=2 npm test` passed 383, failed 0, skipped 6 (389 total), including those tests after the rechecks. Cross-process worker event/revision consistency and immediate revocation, complete action/identity audit, Agy entry points, preview isolation, legacy credentials, Docker/containment portability, and independent security review remain open as above. No merge or security approval.

## SQLite startup contention continuation

SQLite's busy timeout is now configured before attempting `PRAGMA journal_mode=WAL`, rather than afterward. A cross-process regression holds an exclusive rollback-journal database transaction while a child imports the store and releases it after the import starts; startup succeeds with the change, while the prior ordering fails with `Error: database is locked`. This covers a bounded lock during journal-mode initialization, not simultaneous fresh initialization in every filesystem state. Locks held longer than five seconds can still fail, and the change does not solve cross-process worker events, revision propagation, key initialization races, or immediate SSE revocation.

Checks: `npm ci` reported 7 vulnerabilities (1 moderate, 3 high, 3 critical), not remediated. The focused startup contention test passed; `npm run build` passed with the existing Vite chunk-size warning; `ORCHESTRA_TEST_CONCURRENCY=2 npm test` passed 384, failed 0, skipped 6 (390 total). The security inventory and independent review remain incomplete, including all gaps in the preceding handoffs. The inaccessible prior worktree was not touched. No merge or security approval.

## Master-key initialization continuation

`ensureMasterKey` now writes a private temporary file and atomically publishes it with a same-directory hard link, so cooperating processes cannot observe a pathname before the 32-byte key is fully written. A pre-existing key of incorrect length causes startup to fail rather than allowing incompatible encryption; it is not replaced. Eight simultaneous fresh-store processes all used the same key and produced ciphertext decryptable with it, and an invalid existing key was rejected without modification. This is a concurrent stress regression, not a deterministic interleaving proof. The approach assumes hard-link support on the data filesystem; abrupt termination can leave private `.tmp` files. It does not repair keys created incompletely by an older process, coordinate with old versions that still publish early, or establish durability after power loss; administrators should preserve and investigate an invalid key rather than overwrite it.

Checks: `npm ci` succeeded (7 reported vulnerabilities: 1 moderate, 3 high, 3 critical; no remediation). `npm run build` passed with the existing Vite chunk-size warning. `ORCHESTRA_TEST_CONCURRENCY=2 npm test` passed 386, failed 0, skipped 6 (392 total), including the new startup tests. The security inventory and independent review remain incomplete, particularly worker/event and revision consistency, prompt cross-process revocation, action identity races, Agy entry points, preview isolation, legacy credentials, Docker and containment portability. This continuation does not resolve those items. No merge or security approval.

## Cross-connection state validator continuation

`storeRevision()` now independently samples SQLite `PRAGMA data_version` and advances the process-local revision when another connection commits. The marker is separate from the device/secret cache marker, so a preceding cache refresh cannot hide an external commit from `/api/state` conditional requests. A regression performs an update through a second SQLite connection, refreshes the device cache, and verifies that the old state ETag yields 200 with the updated project rather than 304. This is conservative: unrelated external commits also invalidate state, multiple commits may be coalesced, and revisions are not a globally ordered or durable change log. It does not notify SSE clients, relay worker job events, eliminate race windows during response construction, or provide immediate cross-process revocation. A second connection is tested, not a separate process for this specific validator case.

Checks: `npm ci` completed (7 reported vulnerabilities: 1 moderate, 3 high, 3 critical; no remediation). `NODE_ENV=test npx tsx --test tests/protocol-efficiency.test.ts` passed 10/10; `npm run build` passed with the existing Vite chunk-size warning; `ORCHESTRA_TEST_CONCURRENCY=2 npm test` passed 387, failed 0, skipped 6 (393 total). The broader inventory above remains incomplete, especially worker event/revision propagation to live streams, identity race review, CLI entry-point audit, preview isolation, existing credentials, Docker/portability coverage and independent security review. No merge or security approval.

## Cross-process job event replay continuation

Job SSE streams now drain persisted events in SQLite sequence order on each local notification and during their existing one-second authorization polling. This prevents a local event from advancing the cursor past an earlier event written by a different process, and delivers external events to an otherwise idle stream. Authorization is checked before each event; a real HTTP regression inserts events through a separate Node/SQLite process, interleaves a local event and verifies ordered, non-duplicate delivery, including an idle external write. This is bounded polling, not immediate delivery; a blocked event loop or database delays it. It adds per-stream reads, and backlog queries remain unbounded. It does not forward worker record changes or job_update notifications, fix eventBus/revision consistency across processes, provide a durable global change feed, or close the check-to-send revocation race. Other SSE endpoints are not covered. Transactional event emission and adversarial concurrent commits need independent review.

Checks: `npm ci` reported 7 dependency vulnerabilities (1 moderate, 3 high, 3 critical), not remediated. Focused `tests/protocol-efficiency.test.ts` passed 11/11; `npm run build` passed with the existing Vite chunk-size warning; `ORCHESTRA_TEST_CONCURRENCY=2 npm test` passed 388, failed 0, skipped 6 (394 total). The initial focused invocation before installation failed because `fastify` was not installed; it passed after `npm ci`. All earlier unresolved security inventory and independent review remain open; this is not security approval. No merge was performed.

## Legacy repository source projection continuation

`/api/state` (full and summary) and repository create/configure responses now project legacy `source` values through `safeRepository`: URL userinfo (except an SSH username), passwords, queries, fragments, malformed or unsupported URL schemes, and ambiguous non-URL `@`, `?`, or `#` forms are hidden; conventional `git@host:path` is retained. The projection leaves the stored source untouched, so it does not disrupt existing Git configuration or silently migrate credentials. Endpoint tests cover operator state and administrator PATCH for a legacy credential-bearing source; additional cases exercise safe and unsafe source forms. This is a narrow response defense, not complete credential protection: secrets in legacy Git config, `repo.error`, other records, logs, external-operation inputs or source strings that do not match these heuristics may still be exposed, and old credentials are not removed or rotated. Other API and worker projections require audit. The conservative display can hide legitimate unusual repository paths.

Checks: `npm ci` reported 7 vulnerabilities (1 moderate, 3 high, 3 critical), not remediated. `npm run build` passed with the Vite large-chunk warning. `ORCHESTRA_TEST_CONCURRENCY=2 npm test` passed 389, failed 0, skipped 6 (395 total); a subsequent test-only addition passed the focused `tests/protocol-efficiency.test.ts` suite 13/13, but the full suite was not repeated after that addition. Cross-process worker record change delivery, immediate cross-process revocation, action identity race review, Agy entry points, preview isolation, full legacy credential treatment, Docker/containment portability and independent security review remain open. No merge or security approval.

## Cross-process job metadata notification continuation

Job event SSE streams now compare the current authorized job and its checks against a per-stream snapshot during the existing one-second poll, and send a `job_update` when those records change in another process. Local change notifications refresh the snapshot and continue to send immediately. Only the current job's records are compared; broadcasting SQLite's global data version would disclose unrelated project activity. A real HTTP regression writes a job update and then a check from separate Node/SQLite processes and observes both notifications on an operator's stream. The notifications carry no record contents; the client must refetch with normal access checks.

This is not a cross-process event bus or an ordered change log: intermediate changes may be coalesced or reverted between polls, updates may be duplicated, and authorization can change between check and send. Delivery can be delayed by a blocked event loop or database. Snapshotting deserializes all checks for every job stream every second and may be expensive at scale; a bounded indexed query or durable scoped change feed needs design. The general `/api/stream`, workspace and other streams still do not receive worker record changes across processes; the worker's writes are not proxied and revision/eventBus consistency is not established. The regression uses direct SQLite writes, not an actual running worker, and does not cover simultaneous changes, high load, all visibility transitions, or failover. Cross-process immediate revocation and all earlier inventory and independent security review gaps remain open. No merge or security approval.

Checks: the initial build exposed two TypeScript errors in previously added repository projection test fixtures; they now include the required `Row` fields. `npm run build` then passed (existing Vite chunk-size warning). Focused `tests/protocol-efficiency.test.ts` passed 14/14; `ORCHESTRA_TEST_CONCURRENCY=2 npm test` passed 391, failed 0, skipped 6 (397 total). These tests do not establish completeness of Phase 1A.

## Workspace CLI transport selection continuation

`isAllowedWorkspaceModel` now checks a model's `agy-runner` API and `cli:` base URL before accepting an HTTP base URL. Previously a model with an HTTP base URL and `agy-runner` API passed the network-model check for a non-Agy connection; a base URL alone does not establish that the API implementation is network-only. The CLI model is now accepted only for an unconfigured Agy connection, which remains subject to the existing administrator/host/YOLO checks. A direct regression covers the mixed HTTP/CLI API case, a CLI URL, configured Agy, normal network models, and the intended Agy model. This is defensive model selection; the test does not demonstrate that such an alias can be registered through a public endpoint or exercise an actual CLI invocation. It does not establish a comprehensive allowlist of every extension-provided API or a complete audit of Agy/runtime entry points.

Checks: `npm ci` reported 7 vulnerabilities (1 moderate, 3 high, 3 critical), not remediated. Focused `tests/backend-foundations.test.ts` passed 11/11; `npm run build` passed with the existing Vite chunk-size warning; `ORCHESTRA_TEST_CONCURRENCY=2 npm test` passed 392, failed 0, skipped 6 (398 total). Worker/event propagation, prompt cross-process revocation, action identity races, complete CLI audit, preview isolation, legacy credentials, Docker/containment portability, and independent security review remain open as documented above. No merge or security approval.

## Docker config-mask regression continuation

Extended the existing opt-in real-Docker worktree test to put a legacy credential-bearing remote URL in the bare repository config and check both direct reads of `/orchestra-git/config` and `git config --local --list` inside the sandbox. The existing mock-Docker test now checks the read-only `/dev/null` bind mount is present after the common Git directory mount for both writable and read-only sandboxes. This only tests the intended common config mask: it does not prove that other files within the mounted common directory (including worktree-specific config or other legacy credential-bearing files), Git include behavior, alternate mount implementations, or runtime escape routes are safe. No Docker executable is available in this environment, so the real-Docker test was skipped and its new assertions have not been executed. This continuation does not alter production behavior.

Checks: `npm ci` completed; focused sandbox and orchestration suites passed 8, skipped 1 (the real-Docker test). `npm run build` passed with the existing Vite chunk-size warning; `ORCHESTRA_TEST_CONCURRENCY=2 npm test` passed 392, failed 0, skipped 6 (398 total). Worker/event propagation, prompt cross-process revocation, action identity races, Agy entry-point audit, preview isolation, full legacy credential handling, Docker/containment portability, and independent security review remain open as documented above. In particular, masked common config does not establish that mounting the rest of the bare repository is credential-free. No merge or security approval.

## Agy transport pairing and Git mount investigation

The isolated Agy runtime previously accepted an extension registration when either its base URL or API matched the intended CLI transport, and model selection likewise accepted either match. Both now require the exact pair `baseUrl: 'cli:agy'` and `api: 'agy-runner'` for the unconfigured Agy connection. Tests reject mixed HTTP/CLI, other CLI URLs and mismatched APIs, while existing authorized Agy integration fixtures pass. This is a conservative compatibility change: differently configured Agy plugins will be rejected. It does not authenticate extension code, prove the safety of a registered `streamSimple`, or complete the audit of other runtimes and entry points.

A local real-Git experiment enabled `extensions.worktreeConfig`, created a linked worktree, and set a worktree credential helper. Git placed it at `worktrees/wt/config.worktree` under the common Git directory. An arbitrary `legacy-credentials` file could likewise be placed directly in that directory. Since `startSandbox` bind-mounts the entire common directory at `/orchestra-git` and masks only `/orchestra-git/config`, sandbox processes can read those files, including metadata for other worktrees. Read-only mounts do not provide confidentiality, and hiding only the current worktree config would leave the rest exposed. Git include files, reflogs, hooks, and other arbitrary legacy files also require assessment. This is an unresolved credential disclosure risk; do not rely on the current mask for sandbox confidentiality. A proper fix needs a carefully scoped, race-safe Git metadata view, accounting for objects, refs, index/HEAD and Git operations, its lifecycle, and tests with actual Docker; simply checking filenames or adding one mask would be insufficient. The experiment inspected the host-side Git layout, not a running container; Docker remains unavailable here. No existing repository data was scrubbed or credentials rotated.

Checks: `npm ci` succeeded (7 reported vulnerabilities: 1 moderate, 3 high, 3 critical; not remediated). Focused backend and Agy/workspace suites passed 56/56. `npm run build` passed with the existing Vite chunk-size warning. `ORCHESTRA_TEST_CONCURRENCY=2 npm test` passed 392, failed 0, skipped 6 (398 total). Worker event propagation, cross-process revocation, action identity races, Agy entry-point audit, preview isolation, full legacy credential handling, Docker/containment portability, and independent security review remain open as above. No merge or security approval.

## Isolated job CLI boundary continuation

The worker previously selected models with the general `runtime()` and created an Agy bridge even though an isolated job has no host/YOLO workspace-turn grant. An administrator could therefore select Agy for a Docker job and cause its CLI to execute on the host; the containerized shell tool does not sandbox the model provider. `src/server/worker.ts` now rejects the Agy connection before runtime construction or Docker startup, rejects providers advertising CLI models after runtime construction, and rechecks the author's project and provider access before and after asynchronous startup steps. This deliberately makes Agy unavailable to all isolated jobs and pipelines, including administrator jobs; use an authorized host/YOLO workspace turn instead. A running job is not continuously revoked by these startup checks. Trusted extension registration and executable APIs not recognized by `isCliProvider` remain a concern; this is not a comprehensive provider allowlist or proof of isolation. The existing worker Agy bridge code is now unreachable for recognized Agy models but was not removed.

A child-process regression verifies an owner's Agy job fails before `docker run`; it does not invoke a real Agy binary or cover aliases, extension overrides, concurrent revocation, or successful network-provider inference. The test exposed the worker's intentional IPC disconnect handler overwriting failure exit status with zero; intentional teardown now suppresses that handler, retaining the nonzero failure exit. External disconnect cleanup remains unchanged.

The requested scoped Git metadata view is **not implemented**. The common Git directory and, for non-linked repositories, the worktree `.git` directory remain mounted; the existing config mask does not protect worktree configs, other worktrees' metadata, arbitrary files or credentials. A safe replacement needs an isolated metadata snapshot that excludes host config, hooks, includes, alternates and unrelated worktrees, preserves the correct HEAD/index/object semantics without pathname races, and has bounded lifecycle and crash cleanup. It requires real Docker and adversarial concurrent-worktree testing; a partial filename mask or unreviewed clone is not a safe substitute. Do not treat Docker sandbox Git metadata as confidential. Legacy credentials should be rotated and removed by an administrator. No data migration or credential rotation was performed.

Checks: `npm ci` succeeded (7 reported vulnerabilities, 1 moderate, 3 high, 3 critical; not remediated); focused `tests/agy-bridge.test.ts` passed 7/7; `npm run build` passed with the existing Vite chunk warning. `ORCHESTRA_TEST_CONCURRENCY=2 npm test` failed: 392 passed, 1 failed, 6 skipped (399 total). `tests/store-startup-concurrency.test.ts` concurrent fresh startup failed with `Error: database is locked` in `src/server/store.ts:18`, despite the configured busy timeout; the test had passed in earlier runs, so startup contention is still unresolved. The new worker test passed in the full run. Earlier open inventory and independent security review remain required, especially scoped Git isolation, cross-process event consistency and revocation, job identity races, provider audit, preview isolation and Docker/portability coverage. No merge or security approval.

## SQLite startup busy retry continuation

Concurrent fresh SQLite opens may return `SQLITE_BUSY` from journal-mode initialization without waiting for the configured busy handler. Startup now uses a bounded five-second retry for SQLite busy primary/extended codes only, with a short initial SQLite busy timeout; it retries only the idempotent schema initialization statements and restores the normal five-second busy timeout afterward. Other SQLite errors propagate. Long-lived locks still fail startup; the deadline can be exceeded by one SQLite busy-handler wait and process scheduling. The synchronous wait blocks the process during startup. This is not a distributed lock, does not coordinate schema migrations, and does not address runtime contention or worker events. The existing eight-process fresh-start stress regression passed five consecutive runs, and the existing held-lock test plus a new persistent-lock test verify eventual startup and bounded failure. The stress test does not force the specific journal-mode interleaving, so it is evidence rather than a proof that every startup race is fixed.

Checks: `npm ci` reported 7 vulnerabilities (1 moderate, 3 high, 3 critical), not remediated. Focused startup suite passed 4/4; `npm run build` passed with the existing Vite chunk-size warning; `ORCHESTRA_TEST_CONCURRENCY=2 npm test` passed 394, failed 0, skipped 6 (400 total). The Git metadata isolation requested for this stage is still **not implemented**: mounting the common Git directory and non-linked `.git` can expose legacy secrets and other metadata. Docker is unavailable here, and a safe scoped view must preserve Git functionality without exposing arbitrary host metadata or relying on racy path filtering; fail-open masks must not be presented as a solution. The worker CLI restriction is unchanged. Earlier documented open inventory, cross-process consistency, identity and provider audits, credential handling, portability, and independent security review remain outstanding. No merge or security approval.

## Worker resolved-model guard continuation

The worker now checks the exact model returned by `getModel` for the known CLI markers (`api: 'agy-runner'` or a `cli:` base URL) before starting Docker or creating an agent session, in addition to checking the provider and its enumerated models. This defends against a runtime returning a CLI model not present in `getModels`. A unit regression uses a deliberately inconsistent runtime and tests both markers and a network model; it does not demonstrate that a public configuration can construct such a runtime or execute a worker with that runtime. It does not identify arbitrary executable extension APIs, authenticate trusted extensions, or continuously revoke a running job. The existing worker Agy restriction remains in place.

Checks: `npm ci` succeeded (7 reported vulnerabilities: 1 moderate, 3 high, 3 critical; not remediated); focused `tests/backend-foundations.test.ts` passed 12/12; `npm run build` passed with the existing Vite chunk warning; `ORCHESTRA_TEST_CONCURRENCY=2 npm test` passed 395, failed 0, skipped 6 (401 total). No independent security review was obtained.

The requested scoped Git metadata isolation is **still not implemented**: full common Git directories and non-linked `.git` directories remain mounted and can expose credentials and other metadata. The tests above do not establish Docker confidentiality; Docker is unavailable here. This is a critical unresolved issue, not security approval. Earlier gaps, including cross-process events and revocation, action identity races, provider audit, preview isolation, legacy credentials and containment portability, remain open. No merge was performed.

## Sandbox metadata fail-closed mitigation

Removed the bind mount of the entire common Git directory and the bind mount of the checkout's `.git`. Linked worktree `.git` files are masked with read-only `/dev/null`; non-linked `.git` directories are masked with a read-only tmpfs. Symlink and special-file `.git` entries are rejected. The worker CLI restrictions are unchanged. Git metadata is deliberately **unavailable** inside containers; commands and build scripts requiring it will fail. Host-side Git operations remain unchanged. This is a compatibility-breaking mitigation, not the requested functional scoped Git metadata view. No credentials were scrubbed or rotated.

Mock-Docker tests cover both mount shapes, verify no common directory or original `.git` mount, and reject a symlink before Docker invocation. The opt-in real-Docker test now checks linked and non-linked credential-bearing metadata and Git unavailability, but Docker is unavailable here and this test was skipped. The metadata type check and Docker's mount setup are separate operations: a hostile host process able to rename `.git` during setup can race them. Other nested Git directories or sensitive files in the workspace are not filtered. Docker mount semantics, hostile concurrent replacement, rootless/other Docker configurations, lifecycle and portability need independent review and real-container tests; this change is not proof of confidentiality against an adversarial host process. A safe functional scoped Git view remains open, as do the other Phase 1A inventory items, cross-process consistency, revocation, action identity races, provider audit, preview isolation, legacy credentials and independent review. No merge or security approval.

Checks: `npm ci` completed (7 vulnerabilities reported; not remediated); focused orchestration and sandbox tests passed 8, skipped 1; `npm run build` passed with the Vite chunk-size warning; `ORCHESTRA_TEST_CONCURRENCY=2 npm test` passed 395, failed 0, skipped 6 (401 total). The real-Docker test was strengthened after the full run, but remains unexecuted. An initial build before installing dependencies failed because `tsc` was not installed.

## General stream external job invalidation continuation

`/api/stream` now compares a per-connection snapshot of visible job records during its existing one-second authorization polling. External worker job changes can therefore trigger a scoped `jobs` invalidation, including deletions when the user still has project access. This avoids publishing global SQLite activity, which would expose unrelated project activity. The regression writes visible and hidden jobs through a separate SQLite process and verifies the visible ID is delivered and the hidden ID is not. It does not prove timing noninterference or exercise all access transitions.

This is deliberately partial: it polls and serializes all visible jobs per connection each second, which can be expensive at scale; rapid intermediate updates can coalesce, and local job changes can cause duplicate invalidations. Only jobs are covered: other worker-written record kinds and general cross-process event/revision consistency remain unresolved. Snapshot changes after a user loses project access are suppressed, so clients need other means to clear previously visible state. Revocation checks are polling-based across processes, not immediate. The prior documented security and compatibility gaps, including Docker mount setup races, action identity races, Agy entry-point audit, preview isolation, legacy credentials and independent review remain open; this is not security approval. No merge was performed.

Checks: focused `tests/protocol-efficiency.test.ts` passed 15/15; `npm run build` passed with the existing Vite chunk-size warning; `ORCHESTRA_TEST_CONCURRENCY=2 npm test` passed 396, failed 0, skipped 6 (402 total). Docker-dependent coverage remains skipped.

## Review response: upload validation (partial)

The review of ff3f3985ee97d8bd49c11505a89153e3cc0dca34 requested changes. This continuation addresses only the attachment validation finding: the shared schema now allows an explicit set of text-oriented MIME types, normalizes missing/empty browser MIME to `text/plain`, bounds UTF-8 bytes and integer declared sizes to 512 KiB, and the workspace route uses the same attachment and image schemas as the other routes. The data is treated as text, not authenticated as the declared file format. Browsers can supply unrecognized MIME values for files; these are now rejected, a compatibility change. Declared size is bounded but is not checked against the textual data length, since clients can truncate decoded text. Unit tests cover allowed/invalid MIME, size, Unicode byte boundaries, count and SVG image rejection; workspace integration tests exercise the common route, but there are no new route-level rejection tests for every endpoint or browser upload compatibility tests.

Checks: `npm ci` reported 7 dependency vulnerabilities (1 moderate, 3 high, 3 critical); no remediation attempted. Focused attachment and workspace tests passed 12/12. `npm run build` passed with a Vite chunk-size warning. `ORCHESTRA_TEST_CONCURRENCY=2 npm test` passed 397, failed 0, skipped 6 (403 total); Docker-dependent coverage remains skipped.

The five other review findings remain unresolved: shared preview origins allow cross-deployment script access; worker changes lack a complete cross-process event feed; cross-process stream revocation is not immediate; sandbox metadata masking has a mount-setup race and is not verified on real Docker; and job signaling lacks an identity/authorization synchronization boundary. Tests passing do not mitigate these security gaps. Provider access and the rest of the original inventory still need independent re-review. Do not merge or treat this as security approval.

## Active-user provider eligibility continuation

`usable()` previously checked whether the user existed and was enabled only for Agy and the global workspace. For other providers it could return an owned or shared connection for a deleted or disabled user; in particular, an administrator could resume a job under its disabled author's network-provider identity. It now requires an existing, enabled user for every provider before evaluating ownership/sharing. Tests exercise owned and shared network connections after disablement/deletion and an HTTP resume of a disabled author's job. This is a point-in-time check, not continuous revocation or a synchronization boundary for signaling running jobs. It does not by itself check project membership, nor prevent changes following a successful check.

Checks: `npm ci` reported 7 vulnerabilities (1 moderate, 3 high, 3 critical), not remediated. Focused backend and hardening tests passed 29/29. `npm run build` passed with the Vite large-chunk warning. `ORCHESTRA_TEST_CONCURRENCY=2 npm test` passed 399, failed 0, skipped 6 (405 total); real Docker remains unavailable. The five unresolved security review findings immediately above remain open, as do the requested complete branch-wide independent review, provider audit, scoped functional Git metadata, and the original inventory. This is not security approval; do not merge.

## Preview passive-content mitigation

Proxied deployment responses now replace any upstream Content-Security-Policy with `sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'` and set `X-Content-Type-Options: nosniff`. This applies on both ingress servers. It deliberately disables scripts, forms, external stylesheets, network resources and interactive preview apps; the bootstrap `/open` page is not proxied and is unchanged. The aim is to prevent active deployment documents from exploiting the shared origin, not to provide functional isolated deployment origins. Same-origin preview opt-in remains unsafe as a general security boundary. Existing service workers registered before this change could intercept responses; administrators must retire or clear previously used preview origins. Browser enforcement, downloadable/plugin content, redirects, interaction with non-Orchestra reverse proxies, and two simultaneous browser tabs have not been independently tested; do not claim the critical finding is fully resolved. A real per-deployment origin and browser adversarial tests remain preferable.

Checks: `npm ci` reported 7 dependency vulnerabilities (1 moderate, 3 high, 3 critical), not remediated. Focused deployment and preview ingress suites passed 21/21, including overriding a permissive upstream CSP on isolated ingress and checking the policy on dashboard ingress. `npm run build` passed with a Vite chunk-size warning. `ORCHESTRA_TEST_CONCURRENCY=2 npm test` passed 399, failed 0, skipped 6 (405 total); real Docker remains unavailable. These HTTP header tests do not test browser isolation. Cross-process event delivery and immediate revocation, sandbox mount races and Docker validation, job signaling identity races, provider audit, and independent branch-wide review remain open. No merge or security approval.

## Worker draft snapshot continuation (partial)

The general SSE snapshot now also polls project-scoped `resources` and `workflows`, the two draft kinds written directly by the worker, using the existing per-user visibility check and suppressing notifications for unrelated projects. An HTTP regression inserts both kinds through a separate SQLite process and checks visible and hidden projects. This is only best-effort snapshot invalidation, not the requested cross-process change feed: it does not exercise a real worker, capture intermediate/reverted writes, establish commit or revision ordering, cover all record kinds or visibility transitions, or support reliable replay on reconnect. Global resources without a project remain excluded by the existing visibility policy. It increases per-stream scans and serialization, and retains polling delay, duplicate local invalidations, and the revocation check-to-send race. A durable, visibility-scoped feed or write proxy remains required; this change does not resolve the review finding.

Checks: `npm ci` succeeded (7 vulnerabilities reported; not remediated); focused `tests/protocol-efficiency.test.ts` passed 16/16; `npm run build` passed with a Vite large-chunk warning; `ORCHESTRA_TEST_CONCURRENCY=2 npm test` passed 400, failed 0, skipped 6 (406 total). Docker-dependent coverage remains skipped. Shared preview browser isolation, real-Docker and metadata mount races, immediate cross-process revocation, signaling authorization/identity synchronization, complete provider and branch-wide audit, and independent security review remain open as documented above. This is not security approval; do not merge.

## Resume transaction revalidation continuation (partial)

The HTTP resume/approve transaction now rechecks the requesting device and current actor's project write access, checks the execution author's current project access, validates the repository's project, and refuses stale job/repository provider, worktree and model inputs under the SQLite write lock. It takes the provider from the connection revalidated under that lock. An HTTP regression verifies that a lost-access author cannot be resumed by an owner and that a paused pipeline stays paused. This is point-in-time protection for queueing, not continuous authorization: project membership or device state can change immediately after commit. The test does not force the cross-process interleavings. It does not address the separate steer/followup/cancel delivery and immutable execution identity race; a lock around the send alone would not ensure authorization at worker receipt. Other configuration and filesystem race paths still need review.

Checks: `NODE_ENV=test npx tsx --test tests/hardening.test.ts` passed 17/17; `npm run build` passed with the Vite large-chunk warning; `ORCHESTRA_TEST_CONCURRENCY=2 npm test` passed 401, failed 0, skipped 6 (407 total). `npm ci` reported 7 vulnerabilities (1 moderate, 3 high, 3 critical), not remediated. Docker tests remain skipped. The earlier critical/high preview browser verification, durable cross-process event consistency and immediate revocation, Docker metadata mount race, signaling identity boundary, provider audit and independent branch-wide review remain unresolved. No merge or security approval.

## Agent resume transaction revalidation continuation (partial)

`resumeAgentJob` previously checked scope, worktree and provider settings before acquiring the SQLite write lock, then queued the fresh job using those stale inputs; unlike the HTTP resume path it did not revalidate the execution author's project access. It now rechecks the device, active actor and author, project access and scope within the transaction, rejects changed job/repository execution settings, rechecks worktree existence, and takes the provider from the connection revalidated under the lock. A deterministic test mutates the worktree flag, model, author membership and device between the initial read and transaction, verifying that no job is queued. The test uses an in-process guard callback rather than a separate process, and does not establish a continuous authorization boundary after queueing, protect steer/followup/cancel delivery, or prove filesystem paths cannot change after checking. Existing test-job provider exemptions remain. This is a partial hardening, not a resolution of the outstanding identity race.

Checks: after `npm ci` (7 reported vulnerabilities: 1 moderate, 3 high, 3 critical, not remediated), focused `tests/agent-jobs.test.ts` passed 9/9; `npm run build` passed with a Vite large-chunk warning; `ORCHESTRA_TEST_CONCURRENCY=2 npm test` passed 402, failed 0, skipped 6 (408 total). Real Docker remains untested. The critical/high preview browser isolation, durable cross-process event consistency and immediate revocation, Docker metadata mount race, signaling identity boundary, provider audit and complete independent branch-wide review remain unresolved. No merge or security approval.

## Redaction object-key continuation (partial)

The recursive redactor previously masked string values but copied object keys verbatim. Secret-bearing keys in tool output or other structured data could therefore be emitted or persisted unredacted. It now masks keys using the same patterns as values, gives colliding masked keys distinct numbered suffixes, and defines own properties safely (including `__proto__`). A focused regression covers nested keys, collisions and prototype preservation. Masking keys can change object shape and ordering semantics, and numbered suffixes are not stable identifiers for application logic; redacted data is a presentation/logging representation. This does not discover unknown secrets, retroactively scrub persisted data, or address other leak paths.

Checks: `npm ci` reported 7 vulnerabilities (1 moderate, 3 high, 3 critical), not remediated. `NODE_ENV=test npx tsx --test tests/backend-foundations.test.ts` passed 14/14; `npm run build` passed with a Vite chunk-size warning; `ORCHESTRA_TEST_CONCURRENCY=2 npm test` passed 403, failed 0, skipped 6 (409 total). Real Docker remains untested. The critical/high preview browser isolation, durable cross-process event consistency and immediate revocation, Docker metadata mount race, signaling identity boundary, provider audit, and independent branch-wide review remain unresolved. No merge or security approval.

## General SSE batch visibility revalidation (partial)

General SSE invalidations were authorized when queued, but their 60 ms batching delay could expose a job ID after the job moved to another project or the viewer lost membership. The batch now retains each change's scope and rechecks visibility immediately before sending, preferring the current record's scope when it still exists and retaining the last known scope for deletions. Deterministic live-stream tests change the project or membership synchronously before the batch flush and verify the job ID is suppressed while a visible sentinel is delivered. This also suppresses an entire empty batch. Changes during the authorization/send window across processes remain possible; deletion followed by recreation and historical scope, broader event ordering, immediate revocation, and durable cross-process delivery need further design and review. This is not a synchronization boundary or a fix for the outstanding review findings.

Checks: `npm ci` succeeded (7 vulnerabilities reported: 1 moderate, 3 high, 3 critical; not remediated); `NODE_ENV=test npx tsx --test tests/protocol-efficiency.test.ts` passed 18/18; `npm run build` passed with a Vite large-chunk warning; `ORCHESTRA_TEST_CONCURRENCY=2 npm test` passed 405, failed 0, skipped 6 (411 total). Real Docker and browser isolation were not tested. Preview origin security, durable cross-process changes and immediate revocation, Docker metadata mount races, job signaling identity boundary, provider audit and independent branch-wide review remain unresolved. Do not merge or treat this as security approval.

## Direct entity orphan-scope hardening (partial)

`createAppContext().entity` previously allowed every authenticated user to read an entity whose `projectId` was missing, and `canProject` considered a stale membership sufficient even if the project record had been deleted. In particular, a direct job detail request could expose orphaned job data despite the notification/state filtering. Direct entity routes now deny absent project scope except for deliberately global resources, which require an administrator, and require a project record to exist for scoped access, including for administrators. This is a compatibility change for malformed/legacy orphan records and for non-admin readers of global resources. A regression exercises direct job reads with missing and deleted scopes for an operator and owner, and global resource access for both. It does not audit every route or address concurrent scope changes after the check; other helpers such as `canProject` and SSE visibility have not been changed by this patch.

Checks: `npm ci` reported 7 vulnerabilities (1 moderate, 3 high, 3 critical), not remediated. `NODE_ENV=test npx tsx --test tests/hardening.test.ts` passed 18/18; `npm run build` passed with a Vite large-chunk warning; `ORCHESTRA_TEST_CONCURRENCY=2 npm test` passed 406, failed 0, skipped 6 (412 total). Real Docker and browser isolation were not tested. The outstanding critical/high preview isolation verification, durable cross-process events and immediate revocation, Docker metadata mount race, job signaling identity boundary, provider audit and complete independent branch-wide review remain unresolved. Passing tests do not constitute security approval. Do not merge.

## Deleted-project notification visibility (partial)

`isChangeVisibleToUser` previously accepted stale project membership, or administrator role, as sufficient for a scoped change even after the project record was deleted. It now requires an existing project as well as `canProject`, except for the deliberately virtual global workspace. This includes shared-connection project visibility, workspace migrations and review/check scopes; administrator-only kinds and administrator access to connection notifications remain unchanged. Consequently project-deletion notifications themselves are suppressed after deletion; clients cannot rely on those notifications to remove stale project state. The change is a fail-closed mitigation, not a durable deletion feed or a solution for authorization/send races or project ID reuse. A focused test checks several record kinds for a stale member and owner, but does not exercise a live stream deletion or all route visibility helpers.

Checks: after `npm ci`, the focused `tests/protocol-efficiency.test.ts` suite passed 19/19, `npm run build` passed with the Vite large-chunk warning, and `ORCHESTRA_TEST_CONCURRENCY=2 npm test` passed 407, failed 0, skipped 6 (413 total). Real Docker and browser isolation were not tested. The previously documented critical/high preview isolation verification, durable cross-process event delivery and immediate revocation, Docker metadata mount race, job signaling identity boundary, provider audit and complete independent branch-wide review remain unresolved. No merge or security approval.

## Shared project-access helper hardening (partial)

`canProject` previously treated administrator role or a stale membership as sufficient even when the project had been deleted. This affected more than direct entity and notification routes: `/api/state` and other lists, job event stream authorization, workspace access, external deployments, and job execution call the shared helper. The helper now requires the project record to exist, except for the intentionally virtual global workspace, which remains administrator-only. This deliberately denies access to malformed or orphaned records, including to administrators, and can affect legacy data. The check is point-in-time and does not close concurrent deletion/send races or solve deletion notifications. The hardening regression now verifies state summaries for a stale member and owner and the virtual exception. The publication test fixture now creates a real project rather than using a nonexistent project ID; this was required by the new access invariant.

Checks: `npm ci` reported 7 vulnerabilities (1 moderate, 3 high, 3 critical), not remediated. Focused `tests/hardening.test.ts` passed 18/18 and `tests/change-publication.test.ts` passed 3/3. An initial full suite failed the publication test due to its nonexistent-project fixture; after correcting it, `npm run build` passed (Vite large-chunk warning) and `ORCHESTRA_TEST_CONCURRENCY=2 npm test` passed 407, failed 0, skipped 6 (413 total). Real Docker and browser isolation were not tested. The outstanding preview browser isolation verification, durable cross-process change delivery, immediate cross-process revocation, Docker metadata mount race, job signaling identity boundary, provider audit and complete independent branch-wide review remain unresolved. This is not security approval; do not merge.

## Existing-account invite role binding (partial)

An admin could issue an invite for an operator and retain the token; if an owner then promoted that operator to owner, redemption created an owner device for the token holder, bypassing the owner-invite guard. Existing-account invite issuance now records the current account role under a SQLite write transaction, and redemption rejects a role mismatch under its own write transaction. The HTTP invite route also revalidates the actor, device and target under the issuance transaction so a concurrent promotion cannot occur between the owner check and issuance. A live API regression exercises promotion after an admin-issued token, failed redemption without creating a device, and a fresh owner-issued token. This invalidates unredeemed invites on any role change until the role matches again; it is not a permanent revocation mechanism if a role changes away and later back. An already redeemed device is unaffected by subsequent promotion. Legacy invites with a stored role different from the current account must be reissued. Other access operations, including device revocation and account changes, have not been comprehensively serialized or independently reviewed by this patch.

Checks: `npm ci` reported 7 vulnerabilities (1 moderate, 3 high, 3 critical), not remediated. Focused `tests/hardening.test.ts` passed 19/19. An initial full suite failed two test files because internal `issueInvite(userId)` calls historically defaulted to viewer; issuance now derives the role from the target and the focused core/protocol/hardening suites passed 69/69. After the final route change, `npm run build` passed with a Vite large-chunk warning and `ORCHESTRA_TEST_CONCURRENCY=2 npm test` passed 408, failed 0, skipped 6 (414 total). Real Docker and browser isolation were not tested. No deterministic separate-process invite interleaving test was added. Preview origin security and browser verification, durable cross-process change delivery and immediate revocation, Docker metadata mount race, job signaling identity boundary, provider audit and complete independent branch-wide review remain unresolved. Do not merge or treat this as security approval.

## Access mutation transaction continuation (partial)

Device deletion previously checked the actor and target using snapshots outside a write transaction, so an account promotion or actor demotion in another process could commit before deletion. Device deletion now reloads the actor and authenticating device, target device and target role inside a SQLite write transaction, with the owner and administrator checks and deletion in the same transaction. User updates now similarly reload and authorize the actor under the write lock and perform the target/last-owner checks and update under that lock. This serializes these HTTP mutations with other SQLite writers, including invite issuance. It does not impose rules on arbitrary direct store writes, or establish immediate cross-process SSE revocation. A route regression covers target promotion and actor demotion in sequence, not a deterministic cross-process lock interleaving; additional adversarial concurrency tests and review remain necessary.

Checks: `npm ci` reported 7 vulnerabilities (1 moderate, 3 high, 3 critical), not remediated. `NODE_ENV=test npx tsx --test tests/hardening.test.ts` passed 20/20; `npm run build` passed with a Vite chunk-size warning; `ORCHESTRA_TEST_CONCURRENCY=2 npm test` passed 409, failed 0, skipped 6 (415 total). Real Docker and browser isolation were not tested. Preview isolation verification, durable cross-process change delivery and immediate revocation, Docker metadata mount race, job signaling identity boundary, provider audit and complete independent branch-wide review remain unresolved. No merge or security approval.

## Existing-account invite invalidation on account changes (partial)

Existing-account invites whose target role changed were rejected while the role differed, but became valid again if it was changed back; similarly, a token for a disabled account became valid after re-enablement. The user-update route now deletes that account's pending existing-account invites under the same SQLite write transaction when its role actually changes or it is disabled. This makes those credentials stay invalid after a reversal, and serializes the HTTP route with invite issuance and redemption. Invites must be reissued after these changes. It does not revoke already redeemed devices, cover arbitrary direct store writes, or provide a cross-process stream revocation boundary. A route regression covers role-change-and-revert and disable-and-reenable, but not a deterministic separate-process interleaving.

Checks: initial focused test could not run because dependencies were absent; `npm ci` installed them (reported dependency vulnerabilities and install-script warnings; no permissions changed). `NODE_ENV=test npx tsx --test tests/hardening.test.ts` passed 21/21; `npm run build` passed with a Vite chunk-size warning; `ORCHESTRA_TEST_CONCURRENCY=2 npm test` passed 410, failed 0, skipped 6 (416 total). Real Docker and browser isolation were not tested. The outstanding shared preview browser isolation, cross-process change delivery and immediate revocation, Docker metadata mount race, signaling identity boundary, provider audit and complete independent branch-wide review remain unresolved. No merge or security approval.

## Job configuration transaction continuation (partial)

`PATCH /api/jobs/:id` previously authorized a job snapshot and then wrote settings outside a transaction; a concurrent SQLite writer could change its author, agent privileges, actor role, device, or project access between those operations. The database update now reloads the job, actor and device and checks current project write access and privileged-job policy under the SQLite write lock. When an explicit nonempty connection is selected, it must be usable by both the actor and execution author, matching resume's identity requirement. A focused HTTP test covers denial of an actor-only connection and success for the execution author's connection. Existing privileged-job configuration tests also pass. This does not test a forced cross-process interleaving or cover arbitrary out-of-band writes. The active worker settings message is still delivered after commit, without an immutable identity or delivery authorization boundary; the original signaling race remains unresolved. A role or project change after commit is not prevented. Existing connections are not revalidated for both identities on unrelated configuration changes. This is not a complete branch-wide independent security review.

Checks: `NODE_ENV=test npx tsx --test tests/hardening.test.ts` passed 22/22; `npm run build` passed with a Vite large-chunk warning; `ORCHESTRA_TEST_CONCURRENCY=2 npm test` passed 411, failed 0, skipped 6 (417 total). Real Docker and real browser isolation were not verified. The outstanding shared preview browser isolation, cross-process change feed and immediate revocation, Docker metadata mount race and scoped functional metadata, signaling identity boundary, provider audit and complete independent branch-wide review remain unresolved. No merge or security approval.

## Preview grant atomicity groundwork (incomplete isolation)

Preview grant lookup, current user/project authorization, running deployment check, and one-time consumption now execute within the store's `BEGIN IMMEDIATE` transaction. This closes the demonstrated double-claim race between SQLite processes and prevents a disabled or unauthorized user or a stopped deployment from claiming a fresh link. It does **not** bind a grant to a host or provide deployment-origin isolation: the shared preview origin and the unsafe same-origin opt-in remain in place. The existing restrictive CSP is only a partial mitigation; previously installed service workers and other shared-origin risks remain. Do not treat this as the requested preview solution or security approval.

A cross-process regression holds a SQLite writer lock while two already-started processes simultaneously attempt the same claim. Against the pre-change implementation both returned success; with the change exactly one succeeds. The test also checks disabled users, lost project access, stopped deployments and expiration. Focused preview ingress and grant tests passed (7/7); `npm run build` passed with a Vite large-chunk warning. `ORCHESTRA_TEST_CONCURRENCY=2 npm test` passed 412, failed 0, skipped 6 (418 total) before the final test-only additions for access, stopped status and expiration; the expanded grant test passed separately. The test does not establish host isolation, CSRF defenses, or browser behavior.

Still required before completing this stage: implement validated per-deployment origins on a fresh separate-site namespace, host-bound grants and sessions, anti-cookie-tossing and CSRF protections, retire both legacy ingress paths without fallback, add migration guidance and real-browser adversarial and compatibility coverage. No browser executable was present on PATH during this continuation; no browser test was run. Other outstanding Phase 1A review findings and independent review remain open. No merge was performed.

## Preview isolation reassessment (no implementation)

At source revision `4063734b671a34bc082aaf73f34507f3236a5377`, the isolated listener still chooses deployments from shared cookies, and the dashboard-origin ingress still accepts the explicit legacy opt-in. The atomic grant change does not bind sessions to a deployment origin. The existing CSP sandbox is not a substitute for the requested fresh per-deployment browser origins, particularly in the presence of previously installed service workers. No security implementation was added in this continuation: introducing only part of the origin boundary would not satisfy the requested complete, reviewable solution. The named independent review `12682cc8-2dfe-4f29-86f7-7824920c76b7` was not independently obtained in this continuation; the review text included in the change request is historical and cannot be assumed to be that named review.

Browser test environment investigation: Playwright's Chromium 159.0.8154.6 was successfully downloaded without changing the project's dependencies, but it did not launch: `error while loading shared libraries: libnspr4.so: cannot open shared object file: No such file or directory`. `ldd` also showed missing NSS, ATK, D-Bus, X11, GBM, xkbcommon and ALSA libraries. The downloaded temporary browser was removed; no system packages or permissions were changed. A subsequent implementer needs an environment with these runtime libraries and a usable browser sandbox, or an approved isolated browser test environment. Download success alone is not browser-test evidence.

Checks: `npm ci --ignore-scripts` installed dependencies and reported 7 vulnerabilities (1 moderate, 3 high, 3 critical), not remediated. `NODE_ENV=test npx tsx --test tests/preview-grant-concurrency.test.ts tests/previews-ingress.test.ts` passed 7/7; these tests exercise grant atomicity and existing ingress, including the still-enabled same-origin opt-in, not cross-deployment browser isolation. No current-revision build or full test suite was run in this continuation. Required work remains the complete per-deployment origin implementation, real-browser adversarial and compatibility regressions, other outstanding high findings, and independent review. Do not merge or treat this as security approval.

## Cross-process delivery boundary reassessment (design only)

Rechecked the current owner/worker/CLI and stream paths. The detailed candidate
single-owner design, its required enforceability assumptions, an explicit SSE
acknowledgment boundary, and separate-process regression matrix are recorded in
`docs/phase-1a-delivery-boundary-plan.md`. It also records exact browser-test
requirements and explicitly does not claim that a real-browser test exists or
passed. This continuation makes no security code change: the existing processes
still write directly and use process-local events and polling. No current-revision
build or tests were run; dependencies and browser executable were absent. This
is not a fix or security approval. Preview isolation, event/revocation delivery,
job signaling, Docker isolation, and independent review remain open; do not merge.

## Cross-process delivery boundary continuation

`src/server/store.ts` defers job-event notifications made within its synchronous
transaction helper until after commit, discards them on outer or nested rollback,
and dispatches local record changes before job events from the same commit. This
prevents a local listener from observing a rolled-back event and gives local
revocation listeners an opportunity to close before those job notifications.
`tests/store-event-transaction.test.ts` exercises outer and savepoint rollback,
commit visibility and notification ordering. These are local-process properties,
not a cross-process solution or an enforced supported deployment contract.

The requested cross-process delivery/revocation boundary remains **unimplemented**:
worker and CLI mutations can bypass the server's event bus; no lifetime-exclusive
owner or narrow worker/CLI IPC is enforced; no durable globally ordered general
change feed exists; cross-process stream revocation is still polled and can race
with delivery. Do not rely on immediate cross-process revocation. The design and
required multi-process regression evidence remain in
`docs/phase-1a-delivery-boundary-plan.md`. Preview isolation remains a separate
merge blocker. Independent review of the completed scope is still required.

Validation: `NODE_ENV=test npx tsx --test tests/store-event-transaction.test.ts`
passed 2/2; `npm run build` passed with a Vite chunk-size warning;
`ORCHESTRA_TEST_CONCURRENCY=2 npm test` passed 414, skipped 6, failed 0 (420 total).
These tests do not establish the missing cross-process guarantees. `npm ci`
reported 7 dependency vulnerabilities (1 moderate, 3 high, 3 critical); no audit
remediation was attempted.

## Cross-process snapshot coverage continuation (partial only)

The general SSE snapshot now also polls `checks`, `changePipelines`, and
`adminActions`, applying the existing per-user visibility checks. A live-stream
regression writes a check and an admin action via the real store API in a
separate Node process and verifies that the check reaches a project operator,
while the admin action reaches an administrator and is not included in the
operator's observed invalidations. This test does not launch the actual worker;
it exercises the same store write path, not its transitive worker operations.
The additional full-table, per-stream scans increase polling cost and have not
been load-tested.

This is **not** the requested delivery or revocation boundary, nor an enforced
safe deployment contract. Polling still misses intermediate/reverted changes,
other record kinds, ordered delivery, and immediate revocation; authorization
and sends still race with external commits. The one-second idle close test is
not evidence of immediate revocation. No actual-worker write, in-flight
revocation interleaving, durable reconnect, or independent review is provided
in this continuation. The plan in `docs/phase-1a-delivery-boundary-plan.md`
remains unimplemented. Preview isolation is separately blocked; do not merge.

Validation: the targeted new regression passed; `npm run build` passed with a
Vite chunk-size warning; `ORCHESTRA_TEST_CONCURRENCY=2 npm test` passed 415,
skipped 6, failed 0 (421 total). `npm ci` reported 7 dependency vulnerabilities
(1 moderate, 3 high, 3 critical); no audit remediation was attempted.

## CLI revocation and deletion atomicity continuation (partial only)

`del()` now executes its read/delete/notification in the same `BEGIN IMMEDIATE`
transaction when called outside an existing transaction. This prevents a second
SQLite writer from changing the row between the read used for the deletion
notification and the delete. A local regression covers commit, rollback and
repeated deletion. This does not propagate notifications between processes.

A live HTTP regression invokes the actual CLI in a separate process to revoke a
shared device while both general and job streams are open, then generates local
job changes and events after the CLI has exited. It verifies those subsequent
local notifications close the streams without delivering the test marker. The
synchronous child wait intentionally holds the server event loop, so this is not
an in-flight check-to-send interleaving test, does not demonstrate immediate
idle closure, and does not establish a cross-process synchronization boundary.
No actual worker write path was tested here.

The requested boundary and the alternative enforced safe deployment contract
remain unimplemented; no independent review of a completed implementation has
occurred. General changes are still incomplete and polled; external revocation
still races with event delivery. Preview isolation is a separate merge blocker.
Do not merge or rely on immediate cross-process revocation.

Validation: the targeted actual-CLI test passed; the store transaction tests
passed 3/3; `npm run build` passed with a Vite chunk-size warning; and
`ORCHESTRA_TEST_CONCURRENCY=2 npm test` passed 417, skipped 6, failed 0 (423
total). `npm ci` reported 7 dependency vulnerabilities (1 moderate, 3 high,
3 critical); no audit remediation was attempted.

## Owner/IPC/signal/SSE continuation (approved decisions 1–3)

Implemented the approved single-owner contract on this branch:

1. Owner lock + no direct worker writes. `src/server/owner-lock.ts` (SQLite
   EXCLUSIVE lifetime lock on `owner.lock`, `tryAcquireOwnerLock` fails closed
   with `OwnerLockError`) is acquired in `src/server/index.ts` at server start
   (second server exits 1). `src/server/store.ts` gains
   `RELAY_STORE_ROLE=readonly` (`StoreReadOnlyError` in `put/del/transaction/
   event`) and `storeReadOnly()`. Job workers are forked read-only with a
   per-job capability (`ORCHESTRA_JOB_ID/ORCHESTRA_JOB_TOKEN/
   ORCHESTRA_OWNER_SOCKET`); `src/server/worker.ts` routes `propose_resource`,
   `propose_workflow`, `host_terminal` through authenticated owner IPC and only
   reads SQLite directly. `src/server/cli.ts` uses the same IPC when an owner
   socket exists (8s timeout, fail-closed on unreachable owner) and only writes
   directly when the lock is free. Direct SQLite writers outside this remain
   outside the threat model (documented in the delivery-boundary plan).
2. Owner IPC. `src/server/owner-client.ts` (`ownerCall`, line-delimited
   JSON-RPC, 4MB cap, `OwnerUnavailableError` with `outcomeUnknown` on
   timeout) and `src/server/owner-ipc.ts` (`startOwnerIpc`, socket dir 0700,
   socket 0600). Job ops re-validate live job/author/project access
   (`canOperate`) so revoked authors stop worker writes immediately;
   `proposeHostAction` commits proposal + admin action + event in one owner
   transaction (execution still requires admin approval). CLI ops use a
   0600 file token (`owner-cli.token`) with constant-time comparison.
3. Job signals. `src/server/jobs.ts` `withJobSignalLock` serializes
   steer/followup/cancel/settings per job; `signalJobAuthorized` and
   `deliverJobSettingsAuthorized` re-read job/actor/device/project inside the
   lock (stale signals rejected: 401 revoked device, 403 access/admin,
   400 not-running). Routes in `src/server/routes/jobs.ts` (action + thinking
   level) call the authorized entry points. Distinguishes 404 missing job from
   403 forbidden target.
4. SSE authority. `src/server/store.ts` dispatches committed changes to
   `authorityListeners` synchronously, then the legacy event bus; job events
   are dispatched post-commit as well (`changesSince/storeEpoch`,
   `CHANGE_LOG_LIMIT=5000`, expired/future cursor => null => full authorized
   snapshot). `src/server/routes/core.ts` and `src/server/routes/jobs.ts`
   subscribe via `onCommittedChange`; heartbeats replay `changesSince` and
   take a full snapshot when the cursor is expired.
5. Sandbox mounts. Removed the host `.git` bind-mount from
   `src/server/workspace-runtime.ts`; Docker sandbox logic already always
   masks `/workspace/.git` and `/orchestra-git/config`. Git inside the sandbox
   not working is the accepted trade-off (host performs Git ops).
6. Previews. Per-deployment origins are already implemented
   (`src/server/preview-origin.ts`, `src/server/deployments.ts`): exact
   `<label>.<base>` matching, unknown host => 421, cross-origin claim => 403,
   service-worker scripts => 403, `Set-Cookie` stripped upstream.

New runnable proofs: `tests/browser/preview-isolation.mjs` (dependency-free
CDP via built-in WebSocket, same-profile two hostile deployments, asserts
cross-deployment fetch/cookie/storage/SW/WS isolation; SKIP without Chrome)
and `tests/docker/sandbox-git-mask.mjs` (SKIP without docker/image); npm
scripts `test:browser` and `test:docker` added to `package.json`.
`tests/owner-isolation.test.ts` (7/7 passing): second-owner fail-closed +
reacquire, read-only worker child throws `StoreReadOnlyError`, IPC
round-trip + cross-job/stale rejection, CLI token auth, signal-lock ordering
+ stale-signal refusal + revoked-device cancel, synchronous revocation
delivery + ordered replay, no host `.git` mount in the runtime source.

Remaining in this continuation: `npm run build`, full
`ORCHESTRA_TEST_CONCURRENCY=2 npm test`, commit, fresh independent review.

## Final validation of the owner/IPC/signal/SSE/sandbox/preview continuation

Run on this revision after a clean `npm ci`:

* `npm run build` passed (Vite large-chunk warning only).
* `ORCHESTRA_TEST_CONCURRENCY=2 npm test`: 439 tests, 433 passed, 0 failed,
  6 skipped.
* `npm run test:browser` and `npm run test:docker` exit 0 with an explicit SKIP
  in this container (no Chrome binary, no Docker daemon). They have **not**
  been executed here; the real-browser two-deployment isolation run
  (`CHROME_BIN=... npm run test:browser`) and the real-Docker `.git` mask run
  (`npm run test:docker`, image `orchestra-sandbox:node24-chrome`) must be run on
  the host before the preview and sandbox boundaries are treated as verified.

Threat-model note: direct SQLite writers outside the owner lock/IPC (another
process with filesystem access to the data directory, old binaries) are outside
the threat model; the lock and read-only worker role only constrain Orchestra's
own processes. Revocation contract: after the owner commits and acknowledges a
device/user/role change, matching streams are closed and nothing further is
enqueued; bytes already buffered by Node, a proxy or the network may still arrive.
Without a preview base domain, previews fall back to the noninteractive CSP
sandbox. Git inside the sandbox is intentionally unavailable.

## Address stage: CLI-revocation test flake

The candidate-merge failure in `tests/protocol-efficiency.test.ts` ('actual CLI revocation closes both streams before subsequent local delivery') was a test timing bug, not a product defect: the test armed an 8s abort timer, then ran the CLI with `execFileSync`, which blocks the test process's event loop for the full tsx start-up (about 9s under `ORCHESTRA_TEST_CONCURRENCY` load). The timer fired as soon as the loop resumed and aborted the open streams. The test now uses a long guard timer while the child runs and re-arms a 10s bound only for the post-commit delivery assertions. The assertions are unchanged. The test passed 3/3 in isolation after the change; the failure was load-dependent and did not reproduce in one full-suite run before the fix. No production code changed.

Unchanged limits: the real-browser preview test (`npm run test:browser`) and real-Docker `.git` mask test (`npm run test:docker`) still have to run on the host. Direct SQLite writers outside the owner lock/IPC are outside the threat model. Bytes already buffered at revocation may still arrive.

## Address stage: independent review of 8b8ef37 (four findings)

Review verdict was changes_requested with one High, one Medium and two Lows. All four are addressed on this revision:

1. **High — CLI direct-write fallback never took the owner lock (src/server/cli.ts).** `viaOwner` distinguished only socket-file presence and swallowed authoritative owner errors. Fixed: the lock is the authority. The CLI tries authenticated owner IPC first; an `OwnerRequestError` answer from a live owner is final and never falls back. Otherwise it calls `tryAcquireOwnerLock(dataDir, 'cli')` *before* importing the store (no static store import remains in the module) and fails closed when a live owner holds it. Regression: `tests/cli-lock-fail-closed.test.ts` — with a lock-holding process and no usable IPC, `invite`, `recover`, `users` and `revoke` all exit non-zero with a refusal and write nothing (invite/user counts unchanged, victim device intact); with the lock free, direct mode succeeds even when a stale socket file is left behind.
2. **Medium — expired change-feed cursor did not trigger a full snapshot (src/server/routes/core.ts).** `changesSince()` returning null was silently ignored. Fixed: on null the stream sets `latestRev = storeRevision()`, clears pending dirties and emits `{ kinds: [], resync: true }` invalidate so clients refetch all visibility-scoped state. Hidden-feed entries also advance the cursor past the inspected window so it cannot silently fall out of retention. Regression: `tests/change-feed-resync.test.ts` (overflow a `RELAY_CHANGE_LOG_LIMIT=5` ring with hidden jobs => resync invalidate with empty kinds and no leaked ids; in-window change => normal kinds invalidate, no resync).
3. **Low — duplicate SSE subscription (src/server/routes/jobs.ts, routes/core.ts).** Both `onCommittedChange` and the legacy `eventBus 'change'` delivered `job_update`/invalidate twice. Fixed: register `onChange` once via `onCommittedChange` only.
4. **Low — `startSandboxLocked` created `.git` on the host (src/server/docker.ts).** A missing `.git` no longer creates anything host-side; docker creates the tmpfs mountpoint inside the container, and the pre-run recheck requires still-missing (present entries still require same ino/dev/kind). `tests/sandbox-git.test.ts` updated: missing `.git` stays `ENOENT` after mocked starts instead of becoming an empty dir.

Checks on this revision: `npm run build` passes (Vite large-chunk warning only); focused `tests/cli-lock-fail-closed.test.ts` (2/2), `tests/change-feed-resync.test.ts` (2/2) and `tests/sandbox-git.test.ts` (7 pass, 1 skip) pass. Full `ORCHESTRA_TEST_CONCURRENCY=2 npm test`: 443 tests, 437 passed, 0 failed, 6 skipped (the 6 skips are pre-existing environment-gated cases; the earlier sandbox-git expectation failure is fixed and green). `npm run test:browser` / `test:docker` still SKIP without Chrome/Docker in this container and must run on the host. Residual accepted limits unchanged: direct SQLite writers outside the lock/IPC are outside the threat model; already-buffered SSE bytes may arrive; no-preview-domain falls back to the noninteractive CSP sandbox; no Git inside sandboxes.
