# JARVIS Business OS Control Plane — isolated implementation

## Architecture

- Existing Express 5 server remains the host and keeps its current session authentication, Helmet, origin checks, and global API rate limit.
- services/business-os.js provides deterministic task classification, idempotent Neon task creation, read-only dispatch adapters, and evidence-based agent evaluation.
- routes/business-os.js exposes authenticated task, status, dispatch, and evaluation endpoints.
- services/study-card-renderer.js generates a deterministic 1600 x 2000 PNG using an embedded bitmap font and Node built-in zlib. It has no Gemini, external image API, paid quota, browser automation, or third-party runtime dependency.
- routes/study-cards.js exposes a rate-limited PNG endpoint. It accepts the existing JARVIS session or a dedicated API key in X-Jarvis-Study-Card-Key.

## Required runtime configuration

- AGENT_OS_DATABASE_URL: dedicated Neon connection URL for a least-privilege role with access only to agent_os.
- JARVIS_BUSINESS_OS_ENABLED: defaults to false. Keep false until staged integration and acceptance tests pass. When enabled, only four deterministic read-only task types can dispatch.
- JARVIS_STUDY_CARD_TOKEN: random secret stored only in Render environment variables and Make encrypted HTTP API-key connection. Never put the value in source, task payloads, logs, or memory.

## API

- GET /api/business-os/status
- POST /api/business-os/tasks with an objective field and optional Idempotency-Key.
- GET /api/business-os/tasks
- GET /api/business-os/tasks/:taskId
- POST /api/business-os/tasks/:taskId/dispatch
- GET /api/business-os/evaluations
- POST /api/business-os/evaluations/run
- POST /api/study-cards/render returns image/png.

All Business OS routes require a valid JARVIS session. Study-card rendering requires a valid JARVIS session or the dedicated server-to-server API key. External actions, public publishing, deployment, financial operations, destructive database actions, and permission changes are not dispatched.

## Release boundaries

- The implementation branch is isolated from main.
- Do not merge or deploy to the existing Render service until a staging service has verified the current state schema and storage mode. The live service currently has no DATABASE_URL or AGENT_OS_DATABASE_URL variable.
- The existing Render service runs the main branch and its last known live commit is d61c8f4554842b88f35d53bcd4546f3a382fa582.
- The deterministic PNG renderer can be unit-tested in CI. The Make Formula Sheet image test requires the new Render route to be deployed to a staging endpoint and the Make HTTP API-key connection to be configured.
- No public publishing route is called by this implementation.
