# Batch PDF Question Extraction & Diagram Verification

## Status and safety boundary

This is an isolated, modular implementation on `feature/batch-pdf-question-pipeline`. It is not wired into live Render, Make.com, public Telegram channels, or any production worker. The feature must remain disabled until provider adapters, credentials, staging restart tests, and source-PDF QA are complete.

The Neon migration was applied only to the child branch `batch-pdf-question-pipeline-staging` in the connected `Automation` project. It was not applied to `jarvis-db` or the Automation production branch.

## Capacity and Phase 0 intake

- Batch limit: 1–30 PDF files.
- Per-document limit: 1–50 pages.
- Maximum queued pages: 1,500.
- Source validation requires Drive file identity, `application/pdf`, a SHA-256 digest, page count, and `hasSelectableText === false`.
- The pipeline uses page images and a vision adapter. OCR is explicitly disabled; no OCR text is consumed.
- Source PDFs and rasterized page images stay in private object storage. Neon stores IDs, hashes, page checkpoints, extracted structure, diagram vectors, artifact metadata and delivery receipts—not full PDF/image blobs.

## Four phases

1. **Vision extraction** — page-by-page image inspection; preserve printed and handwritten question content, question numbering, sub-question hierarchy and source bounding boxes. Teacher solution annotations are excluded where distinguishable. Ambiguous boundaries must be marked for review, not silently guessed.
2. **Completeness/sequence audit** — compare each page with its predecessor/successor and the document's ordered question ledger. Audit missing numbering, subparts, page continuations and solution-scribble contamination. A review finding blocks later phases.
3. **Diagram reconstruction** — detect source regions, generate sanitized SVG (or other registered vector format), compare against the source crop using a registered visual-similarity adapter, and retry up to three times after the initial attempt. Scores below 0.90 stop for review; they do not get falsely labelled as passed.
4. **PDF rendering and QA** — render white-background pages, verify sequence and diagram fidelity, and reject any non-zero raw-LaTeX leak count. Assemble the document, run post-PDF visual QA, then save privately to Drive and send only to a Telegram chat whose type has been verified as `private`.

## Durable queue and restart behavior

- Each document gets a page row and four phase-job rows per page.
- `FOR UPDATE SKIP LOCKED` claims work atomically.
- Leases allow recovery after worker crashes; stale running leases become claimable again.
- Each phase has bounded attempts, retry scheduling, lease owner and input/output checkpoints.
- A phase can be claimed only after the previous phase is completed. `needs_review` blocks all later phases.
- Completion writes the job output and page checkpoint in a database transaction.
- Finalization refuses to assemble or deliver a document unless all page phase-4 jobs are complete and all questions/diagrams are verified.
- Telegram delivery receipts use a deterministic idempotency key. A retry reuses the same key.

## Database objects

Migration `0003_batch_pdf_question_pipeline` creates:

- `pdf_question_batches`
- `pdf_question_documents`
- `pdf_question_pages`
- `pdf_question_phase_jobs`
- `pdf_question_items`
- `pdf_question_diagrams`
- `pdf_question_artifacts`
- `pdf_question_delivery_receipts`
- `pdf_question_pipeline_events`

The restricted `jarvis_agent_os_app` role has SELECT/INSERT/UPDATE on operational pipeline tables and SELECT/INSERT only on append-only pipeline events. It does not receive DDL, DELETE or TRUNCATE rights.

## Module boundaries

- `services/batch-pdf/validation.js` — batch limits, question structure, safe SVG and final PDF QA gates.
- `services/batch-pdf/queue.js` — Neon transaction-based batch registration, phase claims, leases, checkpoints, question/diagram persistence, readiness checks and delivery receipts.
- `services/batch-pdf/pipeline.js` — provider-agnostic Phase 0–4 orchestration and fail-closed private delivery.
- `tests/batch-pdf-pipeline.test.js` — deterministic unit tests for limits, ordering, OCR prohibition, retries, QA and private delivery gates.
- `db/migrations/0003_batch_pdf_question_pipeline.sql` — isolated staging schema migration.

## Production adapter status

The branch now contains concrete Poppler PDF inspection/rasterization, Gemini Vision extraction/audit/diagram verification, SVG reconstruction, composite SSIM/edge-IoU comparison, ReportLab/Matplotlib PDF compilation, PyMuPDF/Pillow output QA, private Drive upload, and private Telegram delivery adapters.

The adapters are fail-closed when required provider credentials are missing. The Gemini diagram verifier is enabled by default through `GEMINI_API_KEY`; a missing key or malformed verifier response fails the comparison rather than silently accepting a geometry-only score.

Provider integration is still staging-only. The Google Drive connector is disabled by administrator policy and no Telegram bot connector is available through the connected tools. Do not interpret implementation or mock-provider CI as evidence that a real Drive upload or Telegram delivery has succeeded.

## Release gates

Do not enable the feature until:
1. staging Node integration tests prove process-restart recovery against Neon;
2. a representative set of real dark-board PDFs is evaluated page-by-page by a human reviewer;
3. question recall/sequence accuracy and diagram similarity are calibrated on labelled samples;
4. PDF visual QA includes rendered math, subscript/superscript, fractions, matrices and diagrams;
5. Drive and private Telegram adapters are connected with secrets in environment variables/secret manager;
6. rate limits, file-size limits, retention policy, malware checks and audit logs are configured;
7. all CI jobs pass on the feature branch.

No automatic delivery is permitted for documents containing unresolved completeness, annotation or diagram review findings.


## Background worker: local and Render staging setup

### Worker behavior

- Phase 0 is the authenticated intake/API operation. It verifies the Drive PDF identity, MIME type, page count, image-only/no-selectable-text constraint and SHA-256 before registering durable jobs.
- `services/batch-pdf/worker.js` runs bounded worker slots (1–8; default 2). Each slot polls phases 1, 2, 3 and 4 in order. Neon `FOR UPDATE SKIP LOCKED` claims prevent two workers claiming the same phase job.
- The worker renews each phase lease at approximately one-third of its configured lease duration. A failed renewal aborts the current phase; the job is left for lease expiry/reclaim or marked failed by the queue if ownership remains.
- Once all phase-4 jobs, audits, questions and diagrams are verified, a separate document finalization lease protects assembly and private Drive/Telegram delivery. The finalization lease is renewed while delivery runs.
- Phase jobs have four attempts. Terminal `failed` phase jobs are dead letters and are not automatically replayed. Finalization is also bounded to four claims. Expired running leases are recoverable; explicit dead-letter recovery is operator-gated.
- SIGTERM/SIGINT stop new claims and allow active work to drain. Do not configure a Render shutdown grace period shorter than the longest expected provider call; a hard kill is still recoverable through lease expiry.
- Keep a single Render worker instance initially. The database claims are concurrency-safe, but external provider side effects and operational cost should be validated before scaling horizontally.

### Required staging environment variables

Set these only on the isolated staging web/API service and staging background worker. Use Render secret environment variables; never commit values.

| Variable | Required by | Purpose |
|---|---|---|
| `AGENT_OS_DATABASE_URL` | API + worker | Neon connection string for the isolated `batch-pdf-question-pipeline-staging` child branch only |
| `BATCH_PDF_PIPELINE_ENABLED` | API | Must be `true` to expose authenticated intake; leave false elsewhere |
| `BATCH_PDF_WORKER_ENABLED` | Worker | Must be exactly `true` to start the background worker |
| `GEMINI_API_KEY` | Worker | Gemini Vision extraction, audit, reconstruction and semantic verification |
| `GEMINI_VISION_MODEL` | Worker (optional) | Gemini model override; default is `gemini-2.5-flash` |
| `GOOGLE_OAUTH_CLIENT_ID` | API + worker | Google OAuth client |
| `GOOGLE_OAUTH_CLIENT_SECRET` | API + worker | Google OAuth secret |
| `GOOGLE_OAUTH_REFRESH_TOKEN` | API + worker | Google Drive refresh token with least-privilege access to the private staging folder |
| `GOOGLE_DRIVE_PRIVATE_FOLDER_ID` | API + worker | Private staging Drive folder ID |
| `TELEGRAM_BOT_TOKEN` | Worker | Telegram bot token; store as a secret |
| `TELEGRAM_PRIVATE_CHAT_ID` | Worker | Exact private chat ID; `getChat` must confirm `type=private` |
| `BATCH_PDF_WORKER_CONCURRENCY` | Worker (optional) | Integer 1–8; default 2 |
| `BATCH_PDF_WORKER_POLL_MS` | Worker (optional) | Poll interval 250–30000 ms; default 1500 |
| `BATCH_PDF_WORKER_LEASE_SECONDS` | Worker (optional) | Lease 60–1800 seconds; default 300 |
| `BATCH_PDF_WORKER_ID` | Worker (optional) | Stable operator label; unique per worker instance |
| `BATCH_PDF_DEAD_LETTER_RECOVERY_ENABLED` | Recovery command only | Must be exactly `true` for an explicit operator replay |

The API service also needs the existing JARVIS authentication/session secrets and session storage configuration. The CLI uses a short-lived `JARVIS_SESSION_COOKIE`; do not paste it into manifests or shell history.

### Render staging Background Worker: exact setup

Do **not** edit or repurpose the existing live Render service. Create a separate staging service only after the isolated staging database and secrets are ready.

1. In the Render Dashboard, select the non-production workspace/environment and choose **New → Background Worker**.
2. Connect repository `18110priyanshuraj-creator/Jarvis`; select branch `feature/batch-pdf-question-pipeline`; set root directory to `.`.
3. Set **Build Command** to:
   ```bash
   npm ci && python3 -m venv .venv && .venv/bin/pip install -r requirements-pdf.txt
   ```
4. Set **Start Command** to:
   ```bash
   PATH="$PWD/.venv/bin:$PATH" node scripts/batch-pdf-worker.js
   ```
5. The repository `apt.txt` declares `poppler-utils`, `librsvg2-bin`, `python3` and `python3-pip` for the PDF toolchain. Confirm these packages are present in the Render build environment before starting the worker.
6. Set all worker environment variables from the table above. Set `AGENT_OS_DATABASE_URL` to the Neon child branch connection string—not the production branch and never `jarvis-db`. Set `BATCH_PDF_WORKER_ENABLED=true` only after verifying the provider secrets and chat destination.
7. Choose a small instance and one instance initially. Disable automatic scaling until queue throughput, Gemini rate limits, memory use, and delivery idempotency have been tested.
8. Deploy the staging worker. Confirm the startup log reports the configured worker ID and concurrency. Confirm missing required variables cause startup exit before any job is claimed.
9. Submit one controlled image-only fixture PDF through the staging authenticated API. Verify the batch status endpoint, worker phase logs, Neon phase checkpoints, final PDF QA, private Drive permissions, and Telegram private-chat receipt. Then test a 2–3 PDF batch and a forced worker restart to verify lease recovery.
10. Only after those tests pass should the staging worker be considered operational. Do not connect it to production data, production Drive folders, public Telegram chats, or the live Render service.

### Local worker run

After setting the same staging environment variables in a local `.env` file (excluded from Git):

```bash
PATH="$PWD/.venv/bin:$PATH" BATCH_PDF_WORKER_ENABLED=true node scripts/batch-pdf-worker.js
```

The worker loads `dotenv/config`. It emits newline-delimited JSON lifecycle events to stdout and sanitized errors to stderr.

### Explicit dead-letter recovery

Terminal failed phase jobs are not automatically replayed. Inspect the stored error, fix the cause, then use an operator-approved one-job recovery:

```bash
BATCH_PDF_DEAD_LETTER_RECOVERY_ENABLED=true \\
AGENT_OS_DATABASE_URL="$STAGING_DATABASE_URL" \\
node scripts/batch-pdf-worker.js recover-dead-letter <phase-job-uuid>
```

For a document whose finalization exhausted its four attempts:

```bash
BATCH_PDF_DEAD_LETTER_RECOVERY_ENABLED=true \\
AGENT_OS_DATABASE_URL="$STAGING_DATABASE_URL" \\
node scripts/batch-pdf-worker.js recover-finalization <document-uuid>
```

Recovery resets the selected record's retry counter/state only; it does not repair provider credentials, source files, or QA findings. Never run recovery blindly or against a production database.

## Authenticated staging intake API and CLI

The optional Express router is mounted at `/api/batch-pdf`. It uses the existing JARVIS session-cookie authentication, global same-origin/CSRF guard, no-store API policy, Helmet, and a dedicated intake rate limit. It remains disabled unless `BATCH_PDF_PIPELINE_ENABLED=true`.

- `POST /api/batch-pdf/batches` — accepts JSON `{ "batchKey": "...", "documents": [{ "fileId": "private-drive-file-id", "name": "paper.pdf" }] }`. Use an `Idempotency-Key` header for retries. 1–30 PDF references are accepted; PDFs are verified by the source adapter before durable queue registration.
- `GET /api/batch-pdf/batches/:batchId` — returns aggregate document/job progress for the authenticated session.
- Inputs are **private Google Drive file IDs**, not public URLs. The current provider source reads from Drive; raw local-file multipart upload is not implemented by this endpoint.

CLI:
```bash
JARVIS_API_URL=https://your-staging-host.example \
JARVIS_SESSION_COOKIE='jarvis_session=<authenticated-session-cookie>' \
GOOGLE_OAUTH_CLIENT_ID=... GOOGLE_OAUTH_CLIENT_SECRET=... GOOGLE_OAUTH_REFRESH_TOKEN=... \
GOOGLE_DRIVE_PRIVATE_FOLDER_ID=... \
node scripts/run-batch-pdf.js submit manifest.json
node scripts/run-batch-pdf.js status <batch-uuid>
``

Manifest example:
```json
{
  "batchKey": "jee-physics-set-2026-12-10",
  "documents": [
    { "path": "./pdfs/physics-part-1.pdf" },
    { "path": "./pdfs/physics-part-2.pdf" }
  ]
}
```

Required staging environment:
- `BATCH_PDF_PIPELINE_ENABLED=true` — explicit feature gate; keep false outside isolated staging.
- `AGENT_OS_DATABASE_URL` — Neon URL for the isolated staging child branch containing migration `0003_batch_pdf_question_pipeline`; do not point it at production or `jarvis-db`.
- `GEMINI_API_KEY` and optional `GEMINI_VISION_MODEL` (default `gemini-2.5-flash`) — extraction, audit, diagram reconstruction and semantic diagram verification. The verifier fails closed if the key is absent or the response is invalid.
- `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, `GOOGLE_OAUTH_REFRESH_TOKEN`, `GOOGLE_DRIVE_PRIVATE_FOLDER_ID` — private Drive source/output access.
- `TELEGRAM_BOT_TOKEN`, `TELEGRAM_PRIVATE_CHAT_ID` — private-chat-only delivery.
- Existing JARVIS authentication variables and session storage must be configured; the CLI uses a short-lived authenticated `jarvis_session` cookie through `JARVIS_SESSION_COOKIE`. Do not put session cookies or provider secrets in the manifest or commit them to Git.

The API queues private Drive file references. The CLI accepts either local `path` entries (uploads each PDF to the configured private Drive folder and verifies its permissions before intake) or existing `fileId` + `name` references. Worker execution is separate from intake and must be started only in the isolated staging environment. Do not enable this feature in live Render until restart recovery, provider credentials, security review, and representative PDF QA have passed.
