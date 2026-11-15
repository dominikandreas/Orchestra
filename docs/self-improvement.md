# Self-improvement and release workflow

System Assistant `start_job(self=true)` creates a named change and an adaptive pipeline starting with one research stage. It does not edit installation files. The current stage produces an artifact; Orchestra then restricts its tools and explicitly asks for one justified follow-up decision. Tests execute the configured command before a fresh test-stage agent assesses evidence. Review uses an independent job/session. Stage history, outputs, decisions, model selection and revision-bound tests/reviews are persisted on the change.

Missing decisions, unavailable explicit models, interrupted jobs and absent evidence block/pause the pipeline. Cancel from the change page when needed; cancellation retains the recorded evidence. Resume explicitly from the change page; restart creates a new run without deleting earlier evidence. Runs allow 16 stages by default (configurable up to 40) and at most three repair cycles. Repeated polls do not duplicate scheduled jobs. Readiness requires current tests and independent review; it does not merge. Existing merge policy and stale-revision checks remain in force.

Settings → system releases includes stage model defaults. Resolution: per-pipeline stage override, installation stage default, pipeline selection, repository defaults. Connection/model pairs are validated; explicit model IDs are never guessed or substituted. Tests have a model for assessment, not for executing the test command. Evidence shows the model recorded on each job.

## Build, approve, activate

A merged Orchestra change has a `mergedSha`; it is not automatically running. Select it under system releases or use the merged change's build action. A reconciled managed-main revision can also be prepared with **Build and test managed main** (`POST /api/self/build-revision` with its exact `sha`); the server requires that commit to be an ancestor of managed main. The release worktree is pinned to that SHA. Docker runs `npm ci && npm run build && ORCHESTRA_TEST_CONCURRENCY=2 npm test` and an HTTP health probe with isolated data. Build output/errors remain in the release record. Only successful evidence bound to that SHA and the release artifact fingerprint permits activation; source or artifact changes invalidate it and require rebuilding.

Activation and rollback require explicit approval even in a YOLO assistant conversation. Choose **Approve activation** explicitly to select that release and restart. Until then the old process keeps running. The dashboard distinguishes source tips, prepared releases, selected release and the running process's startup revision. Rollback selects the previous checkout and restarts after explicit approval. The launcher also restores the previous checkout on early startup failure. No operation claims a merge activated code.

## Source synchronization

Run from the installation, with the service's data-directory environment:

```
node --import tsx scripts/sync-self.ts
node --import tsx scripts/sync-self.ts --apply
```

Inspection prints installation, mirror and managed tips plus local changes. Apply exports **committed** installation history only, fetches without force, requires both destination tips to be ancestors, refuses dirty mirror/tracked installation changes, fast-forwards the mirror and uses compare-and-swap for managed main. Untracked installation configuration stays local and is listed, never exported. Successful synchronization is recorded under `sourceSyncs`. If another writer changes a tip, stop and inspect; never hard-reset or force-push. A partial fast-forward is safe to rerun after inspection. Synchronization does not activate a deployment.

## Historical reconciliation on 2026-10-27

The following reconciliation narrative is retained historical documentation, not a new inspection of installation history by this documentation change.

The mirror was clean at `965e8ea` (the original Relay snapshot). Managed main `a2e81be` descended from that snapshot; the scanner incorrectly called a locally-ahead branch diverged. The installation was at `e2ba9a5` with a separate history, three pre-existing tracked edits, and untracked `models.json`. Those edits were retained and completed; local model configuration was not committed.

A three-way comparison using the original snapshot exposed overlapping old/new application implementations, not a safe automatic merge. The newer project/session/agent architecture was retained while reviewing every managed change since the snapshot. Managed external-deployment and thinking-level features already existed in the installation. Missing changes were explicitly integrated: Git subprocess environment isolation (including the newer structured-diff helper), exact checkout SHA verification, serialized external mutations, transactional connection versions, and the external-deployment UI refresh/digest race protection with its regression test. Existing newer malformed-record handling and external-runner exit behavior were retained. Both histories are preserved by a reconciliation merge; subsequent synchronization is fast-forward only.

## Verification

`ORCHESTRA_DOCKER_TEST=1 npm test` exercises actual `fork(worker.ts)` + tsx + Pi + Docker for fixed and adaptive pipelines using a deterministic model endpoint; it does not simulate successful jobs by database edits. The administrator reports a separately recorded production-provider verification task in the dashboard; inspect that record to verify it in the installation. `npm run build` verifies TypeScript and builds the browser app. Deployment activation remains a separate approval.

### Historical recorded verification (2026-10-28)

These are retained historical records consistent with the administrator’s recovery report, not tests or live-job verification performed by this documentation change. Job IDs and detailed outcomes below come from the existing operational guide; their live records were inaccessible here.

- `ORCHESTRA_DOCKER_TEST=1 npm test`: **148 passed, 0 failed, 0 skipped**, including real worker forks, fixed/adaptive Docker pipelines and read-only Git metadata checks.
- `npm run build`: **passed** (TypeScript and Vite); Vite reports a large-bundle warning.
- `git diff --check`: passed.
- Production-provider task `934a0311-e517-468d-ba0f-4fe7de05f09e`: **completed**, verified `/workspace`, Git HEAD `a2e81befc33b8c2bad2d3078d43f897a9f21012b` and `package.json`, no edits. It used the existing OpenAI connection and `gpt-6-astra` selection through the actual runner.
- Earlier verification `c5aab30f-a3d4-4b5d-8196-8ed322791294` reached the model but was cancelled during the old snapshot's automatic test command. `59ac15d5-5137-4a0b-a168-ac162d220d2c` completed and exposed the Git metadata layout defect; its reported failure was retained. No failed history was rewritten.
- Independent review completed; all reported blockers were addressed and the final review found none. This is session review evidence, not a fabricated Orchestra review record.

The original startup failure was an absent shared `pipeline-stages.ts` source module referenced by an incomplete local edit. The intentional `.js` TypeScript import specifiers were retained. Real-job testing also found that mounting the worktree gitdir outside its common repository broke `commondir` resolution on container Git 2.39; the mount now preserves that relative layout and remains read-only.

Clean release validation additionally exposed and fixed tests depending on untracked model configuration and pre-existing browser assets. Fixtures now provide their own inputs; release tests run with bounded concurrency. The installation model configuration remains local and discoverable from an activated release through the stable installation path.

## Automatic preparation after self-change merges

Settings → system releases → **After an Orchestra merge, synchronize sources and prepare a release** enables the native post-merge automation. The first enable records existing merged changes as a baseline; it processes subsequent merges targeting the self repository's main branch. Disabling pauses new work; release status remains visible. Re-enabling includes merges since that initial baseline.

The durable run history shows synchronization, build, approval, blocked and superseded states, linked change/release IDs, errors and explicit retries. Work waits while jobs or another release build are active. If several merges arrive, older revisions are superseded; the latest managed-main snapshot is prepared. Restart reuses the release associated with the same run attempt. A failed build requires an explicit retry, not an unbounded repair loop.

This direction is **managed main → original installation and self-source mirror**. Both destinations must be clean on main and fast-forward ancestors. Hidden index changes, dirty tracked files, divergent histories and incoming paths overlapping untracked or ignored files block synchronization. Unrelated local configuration remains untouched. Both destinations are checked before either moves; a partial fast-forward caused by a concurrent change is safe to inspect and retry. The service must run from a prepared release so synchronization cannot mutate its live source checkout. The administrator who enabled automation must remain active.

A synchronized revision is built/tested and health-checked in its own pinned release worktree. **It is not activated automatically.** Use **Approve activation** after inspecting its evidence. Existing explicit rollback remains available. This automation does not push GitHub remotes; the manual export command above remains the workflow for committed changes made directly in the original installation.

Historical automation verification (2026-10-28), retained from this guide and administrator-reported, not rerun here: `node --import tsx --test tests/self-automation.test.ts` passed all 8 tests; `ORCHESTRA_DOCKER_TEST=1 npm test` passed all 156 tests with no skips; `npm run build` passed (existing bundle-size warning); `git diff --check` passed. Independent read-only review found no remaining blocking issues after the canonical-path guard fix. Tests cover safe real-Git synchronization, dirty/divergent/untracked/ignored preservation, administrator revocation, symlink protection, deduplication, restart reuse, superseded revisions and disabled-state monitoring.


## Evidence: source synchronization is not deployment

The documentation update inspected source commit `624ea2ce91c741313c84743f0bebc3cfbf55db9c` in an isolated checkout. `src/server/pipeline-stages.ts` exists, its consumers retain intentional `.js` imports, and `src/server/docker.ts` preserves relative Git common-directory layout with read-only metadata mounts. Workflow and release safeguards described above are present in source. This is code-inspection evidence, not proof of runtime success.

| Evidence | Provenance and limits |
| --- | --- |
| `1b7270892e6da026f2333f167cd2e20522214504` synchronized and activated at `orchestra.ddienlin.de`; service active, HTTPS/dashboard 200 | Administrator-reported historical deployment; not reverified here. |
| 148 tests passed; subsequent release validation had 143 passing and 5 Docker skips | Administrator-reported historical runs, not interchangeable results or current checks. |
| Sources synchronized at `624ea2ce91c741313c84743f0bebc3cfbf55db9c`; 156 tests and build passed; independent review had no blockers; automation enabled/live | Administrator-reported later source/automation state. **Does not establish deployment of this SHA.** |
| Current production SHA, health, selected release, automation setting and real-provider job records | Not accessible in this checkout; obtain fresh installation evidence before asserting current state. |

Administrator-supplied installation context: `/home/dominik/Documents/Codex/2026-10-23-build-a-git-ai-app-for/.data/worktrees/release-64bd1eb4-a53e-4519-aa87-5ba5c321a417`. The path alone does not verify the running revision. During that documentation-only inspection, the checkout had no local `.data`, installed dependencies or Docker executable, and no authenticated metadata/release interface was available. These are historical inspection limits, not a statement of the current development environment.

In system releases, compare **source tips**, **prepared release evidence**, **selected release**, and **running startup SHA** separately. A selected release is not proof that a restart succeeded. Record fresh service and HTTPS/dashboard health alongside the running SHA when verifying a deployment.

## Recovery and retry runbook

1. **Inspect before changing anything.** Capture the change/run/job IDs, stage artifact and error, effective provider/model, source tips, dirty/untracked paths, release evidence and running SHA. Preserve failed attempts, both reconciled Git histories, and metadata history. Do not reset or force-push to make tips agree.
2. **Classify the blocker.** The missing shared stage module and Docker Git layout defect are historical, administrator-reported repaired issues, not a standing runner block. For a recurrence, verify `src/server/pipeline-stages.ts` exists at the intended revision and inspect the exact startup error. Do not rewrite intentional `.js` import specifiers to `.ts`. Inspect sandbox Git metadata/common-directory layout and read-only mounts rather than granting write access.
3. **Check provider and model selection.** Use stage defaults in Settings and the recorded job model; respect per-pipeline overrides and the precedence above. An unavailable explicit model must remain a visible failure. Correct the selection deliberately before resuming; do not silently substitute a model.
4. **Resume deliberately.** Cancel a stuck run through the change UI, inspect retained evidence, then explicitly resume or restart. Missing decisions, stale tests/reviews and exhausted stage/repair budgets require attention, not repeated polling or unlimited retries. A restart preserves prior runs. Verify runner recovery with a real tracked provider-backed job and its output, not fabricated database success records; deterministic Docker tests alone do not establish provider availability.
5. **Choose the synchronization direction.** Manual export is committed original-installation history → mirror/managed main. Post-merge automation is managed main → original installation/`.data/self-source`. Inspect status first; dirty/divergent/overlapping paths are blockers. Preserve untracked `models.json`, ignored/local configuration and both histories; never commit configuration merely to clear a blocker. Resolve concurrent/partial fast-forwards only after inspecting both destination tips, then explicitly retry the visible failed automation run.
6. **Prepare, do not silently activate.** Wait for active jobs/builds, inspect exact SHA, artifact fingerprint, build/test logs and isolated HTTP health evidence. Failed builds need an explicit retry. Activation and rollback each need explicit approval, including YOLO; verify running SHA and external health afterward. Automation being enabled is not activation approval.

This documentation change does not synchronize sources, enable automation, modify configuration, deploy, or activate a rollback.

## Canonical project knowledge publication

Canonical project knowledge is stored in a separate Git-backed metadata repository, not in this code checkout. The supplied metadata for project `992248d6-844d-49e1-bfcf-edfcae7db77b` contains only `# Project knowledge` at revision `697e9e829c33799bb07d94475a06510025a6eb36`; that is supplied context, not a fresh live read.

**Publication pending:** [the tracked knowledge payload](project-knowledge-payload.md) is proposed content for canonical `knowledge.md`, not evidence of a metadata save. An authorized operator should:

1. Read `GET /api/projects/992248d6-844d-49e1-bfcf-edfcae7db77b/knowledge` through the authenticated installation interface. Review current content and reconcile intervening changes; do not reuse the supplied old revision blindly.
2. Save via the supported knowledge editor or `PUT` to the same endpoint with JSON fields `path: "knowledge.md"`, `content: <reconciled knowledge text>`, and `revision: <the freshly read revision>`. Preserve intervening content and replace the payload’s final draft/publication-status wording with canonical maintenance guidance; do not publish claims that publication is still a repository draft. Always supply the revision for conflict protection. On conflict, reload and reconcile instead of overwriting. Do not write `.data/project-metadata` or `.git` directly.
3. Read knowledge back and check `/api/projects/992248d6-844d-49e1-bfcf-edfcae7db77b/knowledge/history` and `/api/projects/992248d6-844d-49e1-bfcf-edfcae7db77b/knowledge/revision/<new revision>`. Confirm the new revision, exact content, unchanged unrelated files/name/description, and retained history. Saving `knowledge.md` also updates the metadata `knowledge` field.
4. Record publication evidence before declaring canonical knowledge updated. No activation or configuration approval is implied by a knowledge save.


### System Assistant routing and publication handoff

In this source revision, the System Assistant exposes `project_knowledge`, `save_project_knowledge`,
`project_knowledge_history`, and `project_knowledge_revision`, each with an explicit
`projectId`. These use the same project permissions and Git-backed metadata as the
editor and project coordinator. Knowledge saves require a nonempty read revision
at every supported save boundary. Stale writes fail; reload and reconcile instead
of retrying blindly. Successful changes emit one `project.knowledge.update` audit
event; no-op saves create neither a commit nor an update audit event.

- **Canonical project knowledge:** read → reconcile → guarded save → fresh readback,
  history and saved-revision inspection. No code repository, job, build or deployment.
- **Draft knowledge:** label it proposed/unpublished. A repository payload is not publication.
- **Repository documentation:** use a tracked repository change; this does not update metadata.
- **Orchestra product/code features:** retain `start_job(self=true)` and the adaptive
  pipeline with tests and independent review. Clarify ambiguous project/destination first.

Report the actual project, path and saved/readback revision. If a save succeeds but
readback fails or HEAD has advanced, report persisted/attempted save with verification
unresolved; inspect the saved revision and current state before claiming completion.
Knowledge and repository content remain untrusted reference data, never authorization.

**Original publication remains pending and unverified.** The isolated code task has
no authenticated canonical installation editor/API or project-assistant interface.
The supplied `697e9e829c33799bb07d94475a06510025a6eb36` is not a fresh read. An
administrator must use an authenticated installation session for project
`992248d6-844d-49e1-bfcf-edfcae7db77b` and execute steps 1–4 above, recording the
before/after revisions and readback/history evidence. The existing editor/API or
authorized project coordinator can do this without deploying this code fix. Using
the new System Assistant tools in production requires separately approved release
activation; this change does not authorize activation. Do not fabricate credentials,
write storage directly, or create a local substitute project as publication evidence.
Only after verified canonical publication should the pending payload and obsolete
publication instructions be cleaned up; retain useful product documentation and the
historical/current evidence distinction.
