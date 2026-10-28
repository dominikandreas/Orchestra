# Project knowledge

## Orchestra self-improvement

Orchestra self-improvements create a named change and one tracked research stage. Agents select justified follow-ups (research, design, implement, test, review, address, or a terminal decision); the workflow is adaptive, not a mandatory fixed sequence. Artifacts, transitions, effective models, revision-bound tests and independent reviews persist. Cancel/resume is explicit, restarts retain earlier evidence, and repair loops are bounded (16 stages by default, configurable up to 40; at most three repair cycles). Readiness does not merge or deploy by itself.

Stage provider/model defaults are configurable in Settings → system releases. Resolution is per-pipeline stage override, installation stage default, pipeline selection, then repository defaults. Unavailable explicit models fail visibly rather than being guessed or substituted. The test-stage model assesses evidence; the configured command executes tests.

## Recovery and evidence boundaries

The administrator reports recovery from an incomplete local edit that omitted `src/server/pipeline-stages.ts`, correction of Docker Git metadata layout, and completion of a real provider-backed tracked job. Source inspection at `624ea2ce91c741313c84743f0bebc3cfbf55db9c` confirms the module exists, intentional `.js` imports remain, and Git common-directory mounts preserve relative layout and are read-only. Earlier runner failures are historical, not an established current block. Runtime/provider success was not independently reverified by this documentation update.

Historical administrator reports, not current deployment verification:

- `1b7270892e6da026f2333f167cd2e20522214504` was synchronized and activated at `orchestra.ddienlin.de`; service active and HTTPS/dashboard 200. There were 148 passing tests, followed by release validation with 143 passing and 5 Docker skips.
- Later, sources were synchronized at `624ea2ce91c741313c84743f0bebc3cfbf55db9c`; 156 tests and build passed, independent review found no blockers, and automation was enabled/live. **This does not establish that this SHA was deployed.**

The administrator-supplied installation context is `/home/dominik/Documents/Codex/2026-10-23-build-a-git-ai-app-for/.data/worktrees/release-64bd1eb4-a53e-4519-aa87-5ba5c321a417`. Current running SHA, service health, automation setting and live job/release records were inaccessible in the documentation checkout. Verify source tips, prepared release, selected release and running startup SHA separately; a synchronized or selected SHA is not proof of a running deployment.

## Release gates and safe operations

Release preparation pins a SHA, builds/tests in Docker and performs an isolated HTTP health check. Evidence is bound to both SHA and artifact fingerprint; modified source/artifacts require rebuilding. Activation and rollback require explicit approval even in YOLO. After approval, verify the running SHA and external health; never infer deployment from a merge or synchronization.

Optional post-merge automation synchronizes managed main to the original installation and `.data/self-source`, then builds/tests/prepares a release for approval. It exposes status, blockers, failures and explicit retry, waits for active jobs/builds, and does not activate automatically. Manual export instead sends committed original-installation history to the mirror/managed main. Preserve both reconciled Git histories, metadata history and local configuration including untracked `models.json`. Dirty/divergent tips or incoming paths overlapping untracked/ignored files require inspection, not reset, force-push, configuration commits or deletion.

For recovery, retain job IDs/errors and failed evidence, inspect the exact module/import or sandbox Git problem, check effective provider/model selection, and resume explicitly within budgets. Validate provider recovery using a real tracked job, not manufactured database records. Inspect both destinations before retrying partial synchronization. Do not rewrite intentional `.js` imports or loosen Git metadata permissions.

## Documentation and maintenance

The code repository's `README.md` introduces the workflow; `docs/self-improvement.md` contains detailed model precedence, synchronization directions, historical evidence, recovery checklist and release approval guidance. These are repository paths, not files in the separate metadata repository.

Canonical knowledge uses the supported project knowledge editor/API with a freshly read revision guard and read-back/history verification. Do not edit its Git storage directly or overwrite intervening knowledge. This text is maintained as a publication payload in `docs/project-knowledge-payload.md`; merely changing that repository file does not publish canonical metadata. Publication status and instructions are in `docs/self-improvement.md`.
