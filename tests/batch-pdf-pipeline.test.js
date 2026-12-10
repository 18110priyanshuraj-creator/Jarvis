import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  validateBatchInput, validateExtractedQuestions, assertSafeSvg, assertFinalPdfQa
} from "../services/batch-pdf/validation.js";
import { createBatchPdfPipeline } from "../services/batch-pdf/pipeline.js";

const svg = '<svg viewBox="0 0 10 10"><path d="M0 0 L10 10"/></svg>';
const job = (phase = 1) => ({
  job_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  page_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  phase, attempts: 1, max_attempts: 4,
  page: { page_number: 1, checkpoint: {} },
  document: { document_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", page_count: 1, source_file_id: "drive-file-001" }
});
function makeQueue(phaseJob = job()) {
  const calls = { completed: [], failed: [], questions: [], diagrams: [], audit: [], ready: 0, artifacts: [], receipts: [] };
  return {
    calls,
    async claimNext() { const next = phaseJob; phaseJob = null; return next; },
    async completeJob(args) { calls.completed.push(args); },
    async failJob(args) { calls.failed.push(args); },
    async persistExtractedQuestions(args) { calls.questions.push(args); },
    async persistDiagrams(args) { calls.diagrams.push(args); },
    async recordAudit(args) { calls.audit.push(args); },
    async getSequenceContext() { return { questions: [], previousPage: null, nextPage: null }; },
    async assertDocumentReady() { calls.ready += 1; },\n    async getDocumentAssemblyData() { return { document: { document_id: job().document.document_id, page_count: 1, source_file_id: "drive-file-001", source_name: "test.pdf" }, questions: [], diagrams: [] }; },
    async recordArtifact(args) { calls.artifacts.push(args); return { artifact_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", batch_id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" }; },
    async getDeliveryReceipt() { return null; },
    async recordDelivery(args) { calls.receipts.push(args); return { status: args.status }; }
  };
}
function adapters(overrides = {}) {
  return {
    source: { async loadPageImage() { return new Uint8Array(32); } },
    vision: { async extractQuestions() { return { questions: [{
      sequenceNo: 1, questionKind: "typed", visualContent: { lines: ["Find x"] },
      sourceRegion: { x: 0, y: 0, width: 20, height: 10 },
      annotationReviewStatus: "checked_no_solution_scribbles", confidence: 0.99
    }] }; } },
    audit: { async auditCompleteness() { return { status: "verified", missingQuestionSequences: [], needsReviewSequences: [] }; } },
    diagrams: {
      async detect() { return []; },
      async recreate() { return { svg, representationType: "svg" }; },
      async compare() { return { fidelityScore: 0.95, evidence: { method: "test" } }; }
    },
    pdf: {
      async renderPage() { return { bytes: new Uint8Array([1]), whiteBackground: true }; },
      async visualQaPage() { return { visualQaPassed: true, whiteBackground: true, mathLeakCount: 0, sequenceValid: true }; },
      async assembleDocument() { return { bytes: new Uint8Array([1,2,3]), whiteBackground: true }; },
      async visualQaDocument() { return { visualQaPassed: true, whiteBackground: true, sequenceValid: true, mathLeakCount: 0, diagramFidelityMin: 0.95, pageCount: 1 }; }
    },
    drive: { async savePrivateArtifact({ sha256 }) { return { private: true, fileId: "private-drive-file", sha256 }; } },
    telegram: {
      async assertPrivateDestination() { return { chatType: "private", chatId: "12345" }; },
      async sendPrivateDocument({ chatId }) { return { private: true, messageId: "tg-1", chatId }; }
    },
    ...overrides
  };
}

test("batch limits accept 30 PDFs × 50 pages and reject 31 PDFs", () => {
  const documents = Array.from({ length: 30 }, (_, i) => ({ fileId: `drive-${i}`, name: `paper-${i}.pdf`, pageCount: 50 }));
  assert.equal(validateBatchInput({ batchKey: "batch-2026-12-10", documents }).totalPages, 1500);
  assert.throws(() => validateBatchInput({ batchKey: "batch-2026-12-10", documents: [...documents, { fileId: "drive-extra", name: "extra.pdf", pageCount: 1 }] }), { code: "INVALID_BATCH_SIZE" });
});

test("vision extraction requires source regions and explicit teacher-annotation review", () => {
  const valid = validateExtractedQuestions([{
    sequenceNo: 1, questionKind: "handwritten", visualContent: { strokes: "represented" },
    sourceRegion: { x: 1, y: 1, width: 10, height: 10 },
    annotationReviewStatus: "excluded_teacher_scribbles"
  }], 3);
  assert.equal(valid[0].teacherAnnotationExcluded, true);
  assert.throws(() => validateExtractedQuestions([{ sequenceNo: 1 }], 1), { code: "INVALID_QUESTION_RECORD" });
});

test("SVG sanitizer rejects scripts and external references", () => {
  assert.equal(assertSafeSvg(svg), svg);
  assert.throws(() => assertSafeSvg('<svg><script>alert(1)</script></svg>'), { code: "UNSAFE_SVG" });
  assert.throws(() => assertSafeSvg('<svg><image href="https://bad.example/x"/></svg>'), { code: "UNSAFE_SVG" });
});

test("final PDF QA rejects raw LaTeX leaks and fidelity below 90 percent", () => {
  assert.throws(() => assertFinalPdfQa({ visualQaPassed: true, whiteBackground: true, sequenceValid: true, mathLeakCount: 1, diagramFidelityMin: 0.99 }), { code: "FINAL_PDF_QA_FAILED" });
  assert.throws(() => assertFinalPdfQa({ visualQaPassed: true, whiteBackground: true, sequenceValid: true, mathLeakCount: 0, diagramFidelityMin: 0.89 }), { code: "FINAL_PDF_QA_FAILED" });
});

test("Phase 1 sends only page image to vision and persists extracted question structure", async () => {
  const q = makeQueue(job(1));
  let visionArgs;
  const a = adapters({ vision: { async extractQuestions(args) { visionArgs = args; return adapters().vision.extractQuestions(); } } });
  const pipeline = createBatchPdfPipeline({ queue: q, adapters: a });
  const result = await pipeline.runOne({ phase: 1, workerId: "worker-phase-1" });
  assert.equal(result.completed, true);
  assert.equal(visionArgs.instructions.doNotUseOcr, true);
  assert.ok(visionArgs.image instanceof Uint8Array);
  assert.equal(q.calls.questions[0].questions.length, 1);
});

test("Phase 3 retries vector reconstruction until visual fidelity reaches 90 percent", async () => {
  const q = makeQueue(job(3));
  let attempt = 0;
  const a = adapters({ diagrams: {
    async detect() { return [{ questionSequenceNo: 1, sourceRegion: { x: 1, y: 2, width: 20, height: 20 } }]; },
    async recreate() { return { svg, representationType: "svg" }; },
    async compare() { return { fidelityScore: [0.55, 0.83, 0.92][attempt++], evidence: { comparison: "fixture" } }; }
  } });
  const result = await createBatchPdfPipeline({ queue: q, adapters: a }).runOne({ phase: 3, workerId: "worker-phase-3" });
  assert.equal(attempt, 3);
  assert.equal(result.completed, true);
  assert.equal(q.calls.diagrams[0].diagrams[0].verificationStatus, "passed");
});

test("Phase 3 stops after bounded retries and blocks Phase 4 for human review", async () => {
  const q = makeQueue(job(3));
  let attempt = 0;
  const a = adapters({ diagrams: {
    async detect() { return [{ questionSequenceNo: 1, sourceRegion: { x: 1, y: 2, width: 20, height: 20 } }]; },
    async recreate() { return { svg }; },
    async compare() { attempt += 1; return { fidelityScore: 0.7, evidence: {} }; }
  } });
  const result = await createBatchPdfPipeline({ queue: q, adapters: a }).runOne({ phase: 3, workerId: "worker-phase-3" });
  assert.equal(attempt, 4);
  assert.equal(result.needsReview, true);
  assert.equal(q.calls.completed[0].status, "needs_review");
});

test("Phase 2 completeness audit marks ambiguous page for review and blocks later phases", async () => {
  const q = makeQueue(job(2));
  const a = adapters({ audit: { async auditCompleteness() { return { status: "needs_review", missingQuestionSequences: [1], needsReviewSequences: [] }; } } });
  const result = await createBatchPdfPipeline({ queue: q, adapters: a }).runOne({ phase: 2, workerId: "worker-phase-2" });
  assert.equal(result.needsReview, true);
  assert.equal(q.calls.audit.length, 1);
  assert.equal(q.calls.completed[0].status, "needs_review");
});

test("Phase 4 refuses pages with raw LaTeX or non-white backgrounds", async () => {
  const q = makeQueue(job(4));
  const a = adapters({ pdf: {
    async renderPage() { return { bytes: new Uint8Array([1]) }; },
    async visualQaPage() { return { visualQaPassed: true, whiteBackground: false, mathLeakCount: 0, sequenceValid: true }; }
  } });
  await assert.rejects(() => createBatchPdfPipeline({ queue: q, adapters: a }).runOne({ phase: 4, workerId: "worker-phase-4" }), { code: "PAGE_PDF_QA_FAILED" });
  assert.equal(q.calls.failed.length, 1);
});

test("finalization stores only QA-passed private PDFs and delivers only to verified private Telegram chat", async () => {
  const q = makeQueue();
  const a = adapters();
  const result = await createBatchPdfPipeline({ queue: q, adapters: a }).finalizeDocument({ documentId: job().document.document_id });
  assert.equal(result.stored.private, true);
  assert.equal(result.delivery.private, true);
  assert.equal(q.calls.ready, 1);
  assert.equal(q.calls.receipts.at(-1).status, "sent");
  assert.equal(q.calls.artifacts[0].sha256, crypto.createHash("sha256").update(new Uint8Array([1,2,3])).digest("hex"));
});

test("finalization hard-blocks a non-private Telegram destination", async () => {
  const q = makeQueue();
  const a = adapters({ telegram: { async assertPrivateDestination() { return { chatType: "group", chatId: "-100123" }; } } });
  await assert.rejects(() => createBatchPdfPipeline({ queue: q, adapters: a }).finalizeDocument({ documentId: job().document.document_id }), { code: "TELEGRAM_DESTINATION_NOT_PRIVATE" });
  assert.equal(q.calls.receipts.length, 0);
});

test("Phase 0 accepts only verified image-only PDFs and checkpoints a 30-document batch", async () => {
  let inspected = 0;
  let registered;
  const q = makeQueue();
  q.registerBatch = async (input) => { registered = input; return { batchId: "batch-1", duplicate: false }; };
  const a = adapters({ source: {
    async inspectPdf({ fileId }) { inspected += 1; return { mimeType: "application/pdf", hasSelectableText: false, pageCount: 50, sha256: "a".repeat(64), name: fileId + ".pdf" }; },
    async loadPageImage() { return new Uint8Array([1,2,3]); }
  }});
  const docs = Array.from({ length: 30 }, (_, i) => ({ fileId: "drive-" + i, name: "input-" + i + ".pdf" }));
  const result = await createBatchPdfPipeline({ queue: q, adapters: a }).enqueueBatch({ batchKey: "batch-phase-zero-2026", documents: docs });
  assert.equal(inspected, 30);
  assert.equal(result.batchId, "batch-1");
  assert.equal(registered.documents.length, 30);
  assert.equal(registered.metadata.totalPages, 1500);
  assert.equal(registered.metadata.ingestionMode, "image_only_no_ocr");
});

test("Phase 0 rejects a PDF with selectable text instead of silently routing it through OCR", async () => {
  const q = makeQueue();
  q.registerBatch = async () => { throw new Error("must not enqueue"); };
  const a = adapters({ source: {
    async inspectPdf() { return { mimeType: "application/pdf", hasSelectableText: true, pageCount: 1, sha256: "b".repeat(64) }; },
    async loadPageImage() { return new Uint8Array([1,2,3]); }
  }});
  await assert.rejects(() => createBatchPdfPipeline({ queue: q, adapters: a }).enqueueBatch({
    batchKey: "batch-with-text-layer", documents: [{ fileId: "drive-file-1", name: "paper.pdf" }]
  }), { code: "SOURCE_PDF_VALIDATION_FAILED" });
});

test("Phase 1 refuses sequence numbers that restart on the next page", async () => {
  const q = makeQueue(job(1));
  q.getSequenceContext = async () => ({ previousPage: { questions: [{ sequenceNo: 8 }] }, questions: [], nextPage: null });
  const a = adapters({ vision: { async extractQuestions() { return { questions: [{
    sequenceNo: 1, questionKind: "typed", visualContent: { lines: ["Q1"] },
    sourceRegion: { x: 0, y: 0, width: 10, height: 10 },
    annotationReviewStatus: "checked_no_solution_scribbles"
  }] }; } } });
  await assert.rejects(() => createBatchPdfPipeline({ queue: q, adapters: a }).runOne({ phase: 1, workerId: "worker-phase-1" }), { code: "CROSS_PAGE_SEQUENCE_INVALID" });
  assert.equal(q.calls.failed.length, 1);
});
