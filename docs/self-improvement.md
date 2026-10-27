# Self-improvement and release workflow

System Assistant `start_job(self=true)` creates a named change and an adaptive pipeline starting with one research stage. It does not edit installation files. The current stage produces an artifact; Orchestra then restricts its tools and explicitly asks for one justified follow-up decision. Tests execute the configured command before a fresh test-stage agent assesses evidence. Review uses an independent job/session. Stage history, outputs, decisions, model selection and revision-bound tests/reviews are persisted on the change.

Missing decisions, unavailable explicit models, interrupted jobs and absent evidence block/pause the pipeline. Resume explicitly from the change page; restart creates a new run without deleting earlier evidence. Runs allow 16 stages by default (configurable up to 40) and at most three repair cycles. Repeated polls do not duplicate scheduled jobs. Readiness requires current tests and independent review; it does not merge. Existing merge policy and stale-revision checks remain in force.

Settings → system releases includes stage model defaults. Resolution: per-pipeline stage override, installation stage default, pipeline selection, repository defaults. Connection/model pairs are validated; explicit model IDs are never guessed or substituted. Tests have a model for assessment, not for executing the test command. Evidence shows the model recorded on each job.

## Build, approve, activate

A merged Orchestra change has a `mergedSha`; it is not automatically running. Select it under system releases or use the merged change's build action. The release worktree is pinned to that SHA. Docker runs `npm ci && npm test && npm run build` and an HTTP health probe with isolated data. Build output/errors remain in the release record. Only successful evidence bound to that SHA permits activation; source changes invalidate it.

Choose **Approve activation** explicitly to select that release and restart. Until then the old process keeps running. The dashboard distinguishes source tips, prepared releases, selected release and the running process's startup revision. Rollback selects the previous checkout and restarts after explicit approval. The launcher also restores the previous checkout on early startup failure. No operation claims a merge activated code.

## Source synchronization

Run from the installation, with the service's data-directory environment:

```
node --import tsx scripts/sync-self.ts
node --import tsx scripts/sync-self.ts --apply
```

Inspection prints installation, mirror and managed tips plus local changes. Apply exports **committed** installation history only, fetches without force, requires both destination tips to be ancestors, refuses dirty mirror/tracked installation changes, fast-forwards the mirror and uses compare-and-swap for managed main. Untracked installation configuration stays local and is listed, never exported. Successful synchronization is recorded under `sourceSyncs`. If another writer changes a tip, stop and inspect; never hard-reset or force-push. A partial fast-forward is safe to rerun after inspection. Synchronization does not activate a deployment.

## Reconciliation on 2026-10-27

The mirror was clean at `965e8ea` (the original Relay snapshot). Managed main `a2e81be` descended from that snapshot; the scanner incorrectly called a locally-ahead branch diverged. The installation was at `e2ba9a5` with a separate history, three pre-existing tracked edits, and untracked `models.json`. Those edits were retained and completed; local model configuration was not committed.

A three-way comparison using the original snapshot exposed overlapping old/new application implementations, not a safe automatic merge. The newer project/session/agent architecture was retained while reviewing every managed change since the snapshot. Managed external-deployment and thinking-level features already existed in the installation. Missing changes were explicitly integrated: Git subprocess environment isolation (including the newer structured-diff helper), exact checkout SHA verification, serialized external mutations, transactional connection versions, and the external-deployment UI refresh/digest race protection with its regression test. Existing newer malformed-record handling and external-runner exit behavior were retained. Both histories are preserved by a reconciliation merge; subsequent synchronization is fast-forward only.

## Verification

`ORCHESTRA_DOCKER_TEST=1 npm test` exercises actual `fork(worker.ts)` + tsx + Pi + Docker for fixed and adaptive pipelines using a deterministic model endpoint; it does not simulate successful jobs by database edits. The production-provider verification task is separately recorded in the dashboard. `npm run build` verifies TypeScript and builds the browser app. Deployment activation remains a separate approval.
