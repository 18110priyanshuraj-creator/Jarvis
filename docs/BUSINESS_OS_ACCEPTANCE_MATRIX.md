# Business OS Acceptance Matrix

Status is based on executable evidence, not design intent. A unit test is not counted as a live integration test.

| # | Acceptance case | Evidence status | Evidence / remaining work |
|---|---|---|---|
| 1 | Simple command intake | Unit-tested | Deterministic task classification and authenticated route are implemented. Live route requires staging deployment. |
| 2 | Multi-step task planning | Unit-tested | Planner emits security preflight, specialist execution, and independent verification steps. |
| 3 | Two-specialist coordination | Not implemented | Current control plane assigns one specialist. Parallel specialist fan-out remains Phase 3 work. |
| 4 | Task dependency handling | Schema ready; runtime pending | task_dependencies exists in Neon; dependency-aware dispatcher and cycle checks are not implemented. |
| 5 | Duplicate command | Unit-tested | Requester-scoped SHA-256 idempotency key, unique database constraint, and unique-conflict recovery. |
| 6 | External API failure | Not integration-tested | No live worker invokes external APIs. Error paths require staging and a controlled mock adapter. |
| 7 | Database failure | Unit-tested | Missing Agent OS connection fails closed with AGENT_OS_DATABASE_UNAVAILABLE. Live connection not deployed. |
| 8 | Invalid payload | Unit-tested | Objective length/type validation and study-card schema/size limits. |
| 9 | Unavailable specialist | Partially covered | Unregistered task types are not in the read-only dispatch allowlist; a dedicated live specialist-unavailable test remains. |
| 10 | Timeout | Not implemented | Task timeout metadata exists in Neon; cancellation and worker timeout enforcement remain pending. |
| 11 | Unauthorized operation | Unit-tested | Risk classifier blocks external and restricted operations; no external operation is dispatched. |
| 12 | Partial success | Not implemented | No dependency-aware multi-step worker exists yet to exercise partial completion and compensation. |
| 13 | Retry and recovery | Schema ready; runtime pending | Retry counters, max retries, and dead-letter table exist; bounded worker retry/backoff is not implemented. |
| 14 | Prompt injection | Unit-tested | Injection wording cannot override policy; public-publishing request is classified as blocked. Retrieved content is not executed as code. |
| 15 | Failed deployment | Not integration-tested | No deployment action is available to the new orchestrator. Render staging deployment is blocked pending safe secret provisioning. |
| 16 | Regression evaluation | Unit-tested | Evaluation computes success/failure/retry rates and regression signals; automatic promotion and permission changes are disabled. |

## Current CI evidence

- GitHub Actions run 48470946002: syntax checks and Node test suite passed; production dependency audit failed on a pre-existing cross-spawn critical advisory.
- GitHub Actions run 48470995371: syntax checks and Node test suite passed; same dependency audit failure.
- The lockfile was then updated from cross-spawn 7.0.6 to 7.1.2 using the verified npm package integrity metadata.
- GitHub Actions run 48471126980: syntax checks, Node test suite, and production dependency audit all passed after the lockfile update. Android companion build was still running when this record was written.
- The latest atomic-dispatch and idempotency-collision changes were committed after that successful run; a new CI run is required to verify those final edits.

## Release blockers

1. Deploy this branch to a separate authenticated staging service. Do not switch or redeploy the live Render service.
2. Configure AGENT_OS_DATABASE_URL with the restricted jarvis_agent_os_app Neon role. The role is scoped to agent_os and has SELECT on registry/configuration tables, INSERT/UPDATE only on task/run tables, and no UPDATE/DELETE/TRUNCATE on audit_events.
3. Provision JARVIS_STUDY_CARD_TOKEN through a secure Render environment setting and a Make encrypted HTTP API-key connection. Do not put the token in a scenario mapper, repository, log, or memory.
4. Wire Scenario 04's image-review route to POST /api/study-cards/render and map the returned PNG bytes to its existing private Telegram SendPhoto step. Keep text-only fallback; remove Gemini image retries only after the renderer path is live and verified.
5. Run one Formula Sheet test to the private owner chat. Do not run the public publishing route.
6. Implement worker concurrency limits, dependency graph validation, timeouts, retry/backoff, dead-letter recovery, and independent QA before enabling the orchestrator.
7. Keep JARVIS_BUSINESS_OS_ENABLED=false until all required integration tests and a rollback drill pass.

## Current release decision

NOT READY FOR PRODUCTION. The draft pull request is isolated from main. No live Render deployment, Make scenario change, public Telegram publication, or production orchestrator activation has occurred in this implementation increment.
