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

## Provider adapter contracts still required

The core deliberately injects provider adapters; it does not invent credentials or claim external execution:

- `source.inspectPdf` must inspect Drive metadata/PDF page count, detect selectable text without OCR, compute SHA-256 and render page images.
- `vision.extractQuestions` must be a genuine image-capable model call. The current repo does not yet bind a vision provider.
- `audit.auditCompleteness` must return a structured, evidence-backed audit.
- `diagrams.detect/recreate/compare` must produce vector geometry and a calibrated visual-comparison score. A score is meaningful only after calibration against human-reviewed diagram pairs.
- `pdf.renderPage/visualQaPage/assembleDocument/visualQaDocument` must implement typeset math, white page backgrounds and image-based post-render QA.
- `drive.savePrivateArtifact` must confirm private access and exact checksum.
- `telegram.assertPrivateDestination/sendPrivateDocument` must verify Telegram chat type and recipient before sending.

At the time of this implementation, the Google Drive connector is disabled by administrator policy and no Telegram bot connector is available in the connected tools. Provider adapters therefore remain unconfigured; no files have been uploaded or messages sent.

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
