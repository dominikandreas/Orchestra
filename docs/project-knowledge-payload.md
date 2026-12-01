# Project knowledge

## Orchestra self-improvement

Orchestra self-improvements create a named change and one tracked research stage. Agents select justified follow-ups (`research`, `design`, `implement`, `test`, `review`, `address`, or a terminal decision); the workflow is adaptive, not a mandatory fixed sequence. Artifacts, transitions, effective models, revision-bound tests, and independent reviews persist. Cancel/resume is explicit, restarts retain earlier evidence, and repair loops are bounded (16 stages by default, configurable up to 40; at most three repair cycles). Readiness does not merge or deploy by itself.

Stage provider/model defaults are configurable in **Settings → System**. Resolution order is per-pipeline stage override, installation stage default, pipeline selection, then repository defaults. Unavailable explicit models fail visibly rather than being guessed or substituted. The test-stage model assesses evidence; the configured command executes tests.

## Verification and evidence boundaries

Always verify source tips, prepared releases, selected releases, and the running startup SHA separately in **Settings → System**. A merged, synchronized, or selected SHA is not proof of a running deployment—check the running process SHA alongside service and HTTPS/dashboard health.

## Release gates and safe operations

Release preparation pins a SHA, builds and tests in Docker, and performs an isolated HTTP health check. Evidence is bound to both SHA and artifact fingerprint; modified source or artifacts require rebuilding. Activation and rollback require explicit approval even in YOLO mode.

Optional post-merge automation synchronizes managed `main` to the original installation and `.data/self-source`, then builds, tests, and prepares a release for approval. It exposes status, blockers, failures, and explicit retry, waits for active jobs/builds, and does not activate automatically. Manual export instead sends committed original-installation history to the mirror and managed `main`. Preserve both reconciled Git histories, metadata history, and local configuration including untracked `models.json`. Dirty or divergent tips or incoming paths overlapping untracked/ignored files require inspection—never reset, force-push, commit local configuration, or delete files to bypass a blocker.

For recovery, retain job IDs/errors and failed evidence, inspect the exact module/import or sandbox Git problem, check effective provider/model selection, and resume explicitly within budgets. Validate provider recovery using a real tracked job rather than manufactured database records. Inspect both destinations before retrying partial synchronization. Do not rewrite intentional `.js` TypeScript import specifiers or loosen Git metadata permissions.

## Documentation and maintenance

The code repository's `README.md` introduces the workflow; `docs/self-improvement.md` contains detailed model precedence, synchronization directions, recovery checklist, and release approval guidance. These are repository paths, not files in the separate project metadata repository.

Canonical knowledge uses the supported project knowledge editor/API (`PUT /api/projects/<projectId>/knowledge`) or Project Assistant tools with a freshly read revision guard and read-back/history verification. Do not edit metadata Git storage directly or overwrite intervening knowledge.
