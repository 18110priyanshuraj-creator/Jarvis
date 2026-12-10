# Render Staging Setup and Rollback Runbook

This runbook is for an isolated Render staging service created from `feature/business-os-control-plane`. Do not attach the live Render service, live production database, or production Make scenarios to this service.

## Required Render environment

Set these values in the staging service's Environment page. Generate secrets in the host or password manager; never commit them, put them in Make module fields, or print them in logs.

| Variable | Required value / purpose |
|---|---|
| `NODE_ENV` | `production` |
| `JARVIS_PASSWORD` | New, unique staging login secret. Required by the existing server startup guard. |
| `DATABASE_URL` | A dedicated staging application database URL, if staging needs the existing Jarvis runtime store. Do not reuse the live database URL. |
| `AGENT_OS_DATABASE_URL` | Neon PostgreSQL connection string for the restricted `jarvis_agent_os_app` role, scoped to the `agent_os` schema. Require TLS/SSL. Do not use the Neon owner/admin URL. |
| `JARVIS_BUSINESS_OS_ENABLED` | `false`. Keep autonomous orchestration disabled during staging verification. |
| `JARVIS_STUDY_CARD_TOKEN` | High-entropy, staging-only API key used by `X-Jarvis-Study-Card-Key` for `POST /api/study-cards/render`. |

The study-card endpoint falls back to the existing authenticated Jarvis session when no valid API key is supplied. For Make, store the staging token only in an encrypted HTTP connection/secret store and send it as the `X-Jarvis-Study-Card-Key` header. Never place it in a mapper, URL, request body, Telegram message, or execution log.

## Neon role requirements

Use the pre-created `jarvis_agent_os_app` login role, not an owner credential. Verify that its grants remain least-privilege before connecting:

- `USAGE` on schema `agent_os`.
- `SELECT` on registry, workflow, task, step, run, evaluation, health, dependency, tool-log, dead-letter and audit tables as required by the application.
- `INSERT/UPDATE` only on the task, step, run and dead-letter operational rows required by the implementation.
- No `UPDATE`, `DELETE`, or `TRUNCATE` on `agent_os.audit_events`.
- No schema ownership, role administration, grant option, or permission-escalation privileges.

If a required query fails under this role, add only the narrow missing grant after reviewing the query. Do not solve it by using the Neon owner URL or granting broad table privileges.

## Safe staging verification

1. Create a new Render Web Service from the feature branch; do not edit the existing live service.
2. Set the environment variables above and deploy the branch to staging only.
3. Confirm startup health, authenticated Jarvis login, and `GET /api/business-os/status`. Expected execution mode is `disabled`.
4. Confirm unauthenticated requests are rejected and the study-card route rate-limits repeated requests.
5. Render a test PNG using the staging key. Verify `Content-Type: image/png`, 1600×2000 dimensions, deterministic output for identical input, and no outbound image-provider call.
6. Run the orchestration test suite with mocked specialist adapters. Do not attach real Make actions or external side-effect adapters.
7. Keep `JARVIS_BUSINESS_OS_ENABLED=false`. Do not enable autonomous workers merely because the mock suite passes.

## Rollback

1. Stop or suspend the staging service; do not alter the live Render service.
2. Revert the staging service to its last known-good staging deployment/commit.
3. Rotate and revoke the staging `JARVIS_STUDY_CARD_TOKEN` and `JARVIS_PASSWORD` if either may have been exposed.
4. Disable the staging Make HTTP connection and remove its secret reference if one was created.
5. Inspect staging logs and Neon audit/dead-letter rows. Preserve audit evidence; do not delete audit events.
6. Verify the live Render service still points to its original branch/deployment and the Make scenario states remain 04/05 Active and 06/07/08 Inactive.

## Release gate

No production merge, live deployment, Make scenario edit, Telegram publication, or orchestrator activation is authorized by this runbook. Production readiness requires separate approval, a staging rollback drill, live integration evidence, and a security review. The canary executor is a guarded adapter contract; it is not wired to Render deployment APIs by this change.
