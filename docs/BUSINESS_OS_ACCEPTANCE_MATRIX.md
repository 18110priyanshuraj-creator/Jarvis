# Business OS Acceptance Matrix

Status distinguishes automated deterministic/mock-adapter coverage from live staging integration. No row below is represented as a live Render, Neon, Make, Telegram, or external-provider test.

| # | Acceptance case | Evidence status | Evidence / remaining work |
|---|---|---|---|
| 1 | Simple command intake | Automated test | Authenticated task intake and safe plan validation are covered. Live HTTP route verification still requires staging. |
| 2 | Multi-step task planning | Automated test | Plan validation and prerequisite ordering are covered by orchestrator tests. |
| 3 | Two-specialist coordination | Mock integration test | Two specialist handlers execute concurrently; observed peak concurrency is asserted against configured limit. Runtime specialist adapters are not connected. |
| 4 | Task dependency handling | Automated test | Unknown dependencies, self-dependencies, cycles, prerequisite output propagation, and dependent blocking are tested. |
| 5 | Duplicate command | Mock database integration test | Existing task-intake test verifies requester-scoped hashed idempotency, duplicate readback, unique-conflict recovery contract, and one transaction only. |
| 6 | External API failure | Mock worker integration test | Specialist failures retry within a bounded count, then enter dead-letter storage. No real external API is invoked. |
| 7 | Database failure | Mock persistence integration test | Persistence adapter failure is surfaced; the orchestrator does not return a successful task result. Live Neon role connection remains unverified. |
| 8 | Invalid payload | Automated test | Empty/oversized plans, unsafe IDs, invalid permission levels, malformed dependencies, and timeout/retry bounds are rejected. |
| 9 | Unavailable specialist | Mock integration test | Missing specialist handler is recorded as a recoverable dead-letter; dependent steps do not execute. |
| 10 | Timeout | Mock worker integration test | Per-step deadline aborts the worker signal, records WORKER_TIMEOUT, and dead-letters the step. Worker adapters must honor AbortSignal to stop underlying I/O. |
| 11 | Unauthorized operation | Automated security test | Permission-level 3 and non-zero permission steps fail before handler dispatch; no self-expansion API exists. |
| 12 | Partial success | Mock integration test | Independent successful steps remain completed; dependent work is blocked when a prerequisite dead-letters. |
| 13 | Retry and recovery | Mock integration test | Exponential backoff with jitter is capped; retry count, recovery attempt count, recovery timeout, and dead-letter requeue are bounded. |
| 14 | Prompt injection | Automated security test | Prompt-injection wording cannot override the deny policy or change a public-publishing request into an allowed task. |
| 15 | Failed deployment | Guard test only | Deployment/external-side-effect permission levels are rejected before handler dispatch. A real Render failed-deployment drill is intentionally pending. |
| 16 | Regression evaluation | Mock adapter integration test | Canary requires eligible evidence, caps exposure at 10%, persists the last-known-good release anchor, and rolls back after regression—even after executor restart. Permission fingerprints are checked before/after traffic changes. |

## Implementation notes

- `services/business-os-orchestrator.js` provides dependency-graph validation, bounded specialist fan-out, per-worker AbortSignal timeouts, bounded retries with capped exponential backoff/jitter, dead-letter writes, and bounded recovery.
- `createCanaryPromotionExecutor` requires an injected durable last-known-good adapter, an explicit enable flag, complete promotion evidence, and an unchanged permission fingerprint. It changes traffic only through the injected adapter; it does not grant permissions or call Render APIs.
- The orchestration and canary engines are not wired to production specialist/Render adapters. `JARVIS_BUSINESS_OS_ENABLED=false` remains mandatory. This PR does not activate external side effects.
- Unit/mock-adapter coverage is not equivalent to a deployed staging integration test. Render, Neon, Make, private Telegram, and rollback drill evidence remain release gates.

## Current CI evidence

- GitHub Actions run `48473260943` on head commit `2d30e4e87956ae8f1681f80bce270ea882240a10`: **both jobs succeeded**.
- Node.js 22 job: locked install passed; syntax checks and `node --test` passed (**480 tests, 480 passed, 0 failed**); deterministic 1600×2000 PNG preview rendered and uploaded; production dependency audit reported **0 vulnerabilities**.
- Android Companion job: `testDebugUnitTest`, debug/release assembly, APK ZIP integrity checks, release metadata, and artifact upload all passed.
- Run `48473260943` verifies the orchestration module and acceptance tests present at that head. Live staging integrations are still pending; passing CI is not a production-readiness sign-off.

## Render staging environment

See [RENDER_STAGING_RUNBOOK.md](./RENDER_STAGING_RUNBOOK.md) for the exact environment variables, restricted Neon role requirements, safe staging steps, and rollback procedure.

## Release blockers

1. Provision a separate Render staging service with staging-only credentials and the restricted `jarvis_agent_os_app` Neon role.
2. Implement and inject a durable dead-letter adapter and real specialist adapters; require each worker to honor AbortSignal and idempotency.
3. Implement and inject a durable canary traffic adapter and verify a staging rollback drill. The current canary executor is a guarded adapter contract, not a Render deployment integration.
4. Run the authenticated route tests and one private Formula Sheet PNG test through staging. Do not publish publicly.
5. Keep `JARVIS_BUSINESS_OS_ENABLED=false` until staging evidence and independent review pass.

## Current release decision

**NOT READY FOR PRODUCTION.** The PR remains isolated from `main`. No live Render deployment, Make scenario edit, public Telegram publication, or orchestrator activation has occurred in this increment.
