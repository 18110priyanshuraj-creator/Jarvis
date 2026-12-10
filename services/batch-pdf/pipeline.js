import crypto from "node:crypto";
import { assertFinalPdfQa, assertSafeSvg, validateExtractedQuestions } from "./validation.js";

const FIDELITY_THRESHOLD = 0.9;
const MAX_DIAGRAM_RETRIES = 3;

function assertAbort(signal) {
  if (signal?.aborted) throw signal.reason || Object.assign(new Error("Pipeline job cancelled."), { code: "TASK_CANCELLED" });
}

export function createBatchPdfPipeline({ queue, adapters, onEvent = async () => {} } = {}) {
  if (!queue || typeof queue.claimNext !== "function" || typeof queue.completeJob !== "function" || typeof queue.failJob !== "function") {
    throw new TypeError("A durable batch PDF queue is required.");
  }
  const required = ["source", "vision", "audit", "diagrams", "pdf", "drive", "telegram"];
  for (const key of required) if (!adapters?.[key]) throw new TypeError(`Missing ${key} adapter.`);

  async function enqueueBatch({ batchKey, documents, metadata = {}, signal } = {}) {
    assertAbort(signal);
    if (!Array.isArray(documents) || documents.length < 1 || documents.length > 30) throw Object.assign(new TypeError("A batch must contain 1-30 PDFs."), { code: "INVALID_BATCH_SIZE" });
    const inspected = [];
    for (const document of documents) {
      assertAbort(signal);
      const source = await adapters.source.inspectPdf({ fileId: document.fileId, signal });
      if (source?.mimeType !== "application/pdf" || source?.hasSelectableText !== false ||
          !Number.isInteger(source?.pageCount) || source.pageCount < 1 || source.pageCount > 50 ||
          !/^[a-f0-9]{64}$/i.test(source?.sha256 || "")) {
        throw Object.assign(new Error("Source must be a verified image-only PDF with 1-50 pages and a SHA-256 checksum."), { code: "SOURCE_PDF_VALIDATION_FAILED" });
      }
      inspected.push({ fileId: document.fileId, name: source.name || document.name, pageCount: source.pageCount, sha256: source.sha256 });
    }
    return queue.registerBatch({ batchKey, documents: inspected, metadata: { ...metadata, ingestionMode: "image_only_no_ocr", totalPages: inspected.reduce((sum, item) => sum + item.pageCount, 0) } });
  }

  async function runOne({ phase, workerId, signal, onClaim, leaseSeconds = 300 } = {}) {
    assertAbort(signal);
    const job = await queue.claimNext({ phase, workerId, leaseSeconds });
    if (!job) return { claimed: false };
    let releaseLease;
    try {
      releaseLease = await onClaim?.(job);
      const page = job.page;
      const doc = job.document;
      const pageImage = await adapters.source.loadPageImage({ document: doc, pageNumber: page.page_number, signal });
      if (!(pageImage instanceof Uint8Array) || pageImage.byteLength < 16 || pageImage.byteLength > 20 * 1024 * 1024) throw Object.assign(new Error("Rasterized page image is missing or exceeds the 20 MiB limit."), { code: "INVALID_PAGE_IMAGE" });
      assertAbort(signal);
      let output;
      if (phase === 1) {
        const sequenceContext = await queue.getSequenceContext({ documentId: doc.document_id, pageNumber: page.page_number });
        const priorQuestions = sequenceContext.previousPage?.questions || [];
        const priorMaxSequence = priorQuestions.reduce((max, item) => Math.max(max, Number(item.sequenceNo) || 0), 0);
        const visionResult = await adapters.vision.extractQuestions({
          image: pageImage, pageNumber: page.page_number, documentPageCount: doc.page_count,
          priorSequenceContext: priorQuestions,
          instructions: {
            sourceMode: "image_only_vision",
            doNotUseOcr: true,
            preservePrintedAndHandwrittenQuestionText: true,
            preserveQuestionAndSubquestionOrder: true,
            excludeTeacherSolutionScribbles: true,
            markAmbiguousAnnotationBoundariesForReview: true
          }, signal
        });
        const questions = validateExtractedQuestions(visionResult.questions, page.page_number);
        if (questions.length && questions[0].sequenceNo <= priorMaxSequence) throw Object.assign(new Error("Question sequence must continue after the previous page."), { code: "CROSS_PAGE_SEQUENCE_INVALID" });
        output = { questions, sequenceContext: visionResult.sequenceContext || null, imageEvidence: visionResult.imageEvidence || null };
        await queue.persistExtractedQuestions({ job, questions });
      } else if (phase === 2) {
        const context = await queue.getSequenceContext({ documentId: doc.document_id, pageNumber: page.page_number });
        output = await adapters.audit.auditCompleteness({
          pageImage, pageNumber: page.page_number, pageCount: doc.page_count,
          questions: context.questions, previousPage: context.previousPage, nextPage: context.nextPage,
          checks: ["missing_question_numbers","missing_subquestions","sequence_order","page_boundary_continuations","teacher_solution_contamination"],
          signal
        });
        if (output?.status !== "verified" && output?.status !== "needs_review") throw Object.assign(new Error("Completeness audit returned an invalid status."), { code: "INVALID_AUDIT_RESULT" });
        await queue.recordAudit({ job, output });
      } else if (phase === 3) {
        const detected = await adapters.diagrams.detect({ image: pageImage, pageNumber: page.page_number, signal });
        const results = [];
        for (const diagram of (detected || [])) {
          let best = null;
          for (let attempt = 0; attempt <= MAX_DIAGRAM_RETRIES; attempt += 1) {
            assertAbort(signal);
            const vector = await adapters.diagrams.recreate({ image: pageImage, diagram, attempt, signal });
            const svg = assertSafeSvg(vector.svg);
            const comparison = await adapters.diagrams.compare({ image: pageImage, diagram, svg, method: "registered_visual_similarity", signal });
            const score = Number(comparison?.fidelityScore);
            if (!Number.isFinite(score) || score < 0 || score > 1) throw Object.assign(new Error("Diagram comparator returned an invalid fidelity score."), { code: "INVALID_FIDELITY_SCORE" });
            const candidate = { svg, representationType: vector.representationType || "svg", fidelityScore: score, comparisonEvidence: comparison.evidence || {}, attempts: attempt + 1 };
            if (!best || score > best.fidelityScore) best = candidate;
            if (score >= FIDELITY_THRESHOLD) break;
          }
          if (!diagram.sourceRegion || !Number.isInteger(diagram.questionSequenceNo)) throw Object.assign(new Error("Detected diagram must include sourceRegion and questionSequenceNo."), { code: "INVALID_DIAGRAM_REGION" });
          results.push({ ...best, sourceRegion: diagram.sourceRegion, questionSequenceNo: diagram.questionSequenceNo, verificationStatus: best.fidelityScore >= FIDELITY_THRESHOLD ? "passed" : "needs_review" });
        }
        output = { diagrams: results, minimumFidelity: results.length ? Math.min(...results.map((x) => x.fidelityScore)) : 1, needsReview: results.some((x) => x.verificationStatus !== "passed") };
        await queue.persistDiagrams({ job, diagrams: results });
      } else if (phase === 4) {
        const rendered = await adapters.pdf.renderPage({ document: doc, pageNumber: page.page_number, pageImage, signal });
        const qa = await adapters.pdf.visualQaPage({ document: doc, pageNumber: page.page_number, rendered, signal });
        if (!qa || qa.visualQaPassed !== true || qa.whiteBackground !== true || qa.mathLeakCount !== 0 || qa.sequenceValid !== true) {
          throw Object.assign(new Error("Rendered page failed visual QA."), { code: "PAGE_PDF_QA_FAILED", details: qa || null });
        }
        output = { rendered, qa };
      } else {
        throw Object.assign(new Error("Unsupported pipeline phase."), { code: "INVALID_PHASE" });
      }
      assertAbort(signal);
      const completionStatus = (phase === 2 && output?.status !== "verified") || (phase === 3 && output?.needsReview) ? "needs_review" : "completed";
      await queue.completeJob({ jobId: job.job_id, workerId, output, status: completionStatus });
      await onEvent({ type: "phase.completed", phase, jobId: job.job_id, pageId: job.page_id });
      return { claimed: true, completed: completionStatus === "completed", needsReview: completionStatus === "needs_review", phase, output };
    } catch (error) {
      await queue.failJob({ jobId: job.job_id, workerId, error });
      await onEvent({ type: "phase.failed", phase, jobId: job.job_id, code: error?.code || "PHASE_FAILED" });
      throw error;
    } finally {
      if (typeof releaseLease === "function") await releaseLease();
    }
  }

  async function finalizeDocument({ documentId, signal } = {}) {
    assertAbort(signal);
    await queue.assertDocumentReady(documentId);
    if (typeof queue.getDocumentAssemblyData !== "function") throw Object.assign(new Error("Queue adapter must provide full question ledger and diagram vectors."), { code: "ASSEMBLY_DATA_UNAVAILABLE" });
    const assembly = await queue.getDocumentAssemblyData(documentId);
    const pageAssets = [];
    for (let pageNumber = 1; pageNumber <= Number(assembly.document.page_count); pageNumber += 1) {
      const pageImage = await adapters.source.loadPageImage({ document: { ...assembly.document, document_id: documentId }, pageNumber, signal });
      pageAssets.push({ pageNumber, bytes: pageImage });
    }
    const assembled = await adapters.pdf.assembleDocument({ documentId, questions: assembly.questions, diagrams: assembly.diagrams, pageAssets, signal });
    if (!assembled || assembled.whiteBackground !== true || !(assembled.bytes instanceof Uint8Array)) {
      throw Object.assign(new Error("PDF assembler must return PDF bytes on a white background."), { code: "PDF_ASSEMBLY_INVALID" });
    }
    const computedSha256 = crypto.createHash("sha256").update(assembled.bytes).digest("hex");
    const rawQa = await adapters.pdf.visualQaDocument({ documentId, pdf: assembled, signal });
    const diagramFidelityMin = assembly.diagrams.length ? Math.min(...assembly.diagrams.map((item) => Number(item.fidelityScore))) : 1;
    const qa = { ...rawQa, diagramFidelityMin };
    assertFinalPdfQa(qa);
    assertAbort(signal);
    const stored = await adapters.drive.savePrivateArtifact({
      documentId, pdf: assembled, sha256: computedSha256,
      idempotencyKey: `jarvis-pdf:${documentId}:${computedSha256}`, signal
    });
    if (stored?.private !== true || !stored?.fileId || stored.sha256 !== computedSha256) {
      throw Object.assign(new Error("Drive adapter did not confirm private storage with the exact artifact checksum."), { code: "DRIVE_SAVE_UNVERIFIED" });
    }
    const artifact = await queue.recordArtifact({
      documentId, fileId: stored.fileId, sha256: computedSha256,
      metadata: { pageCount: qa.pageCount, visualQaPassed: true, diagramFidelityMin: qa.diagramFidelityMin }
    });
    const privateDestination = await adapters.telegram.assertPrivateDestination({ signal });
    if (privateDestination?.chatType !== "private" || !privateDestination?.chatId) {
      throw Object.assign(new Error("Telegram destination is not verified as a private chat."), { code: "TELEGRAM_DESTINATION_NOT_PRIVATE" });
    }
    const idempotencyKey = `jarvis-telegram:${documentId}:${computedSha256}`;
    const prior = await queue.getDeliveryReceipt(idempotencyKey);
    if (prior?.status === "sent") {
      return { stored, artifact, delivery: { private: true, messageId: prior.provider_message_id }, qa, alreadyDelivered: true };
    }
    await queue.recordDelivery({
      batchId: artifact.batch_id, artifactId: artifact.artifact_id, channel: "private_telegram",
      destinationRef: String(privateDestination.chatId), status: "pending", idempotencyKey
    });
    let delivery;
    try {
      delivery = await adapters.telegram.sendPrivateDocument({
        documentId, fileId: stored.fileId, sha256: computedSha256,
        chatId: privateDestination.chatId, idempotencyKey, signal
      });
      if (delivery?.private !== true || !delivery?.messageId || String(delivery.chatId) !== String(privateDestination.chatId)) {
        throw Object.assign(new Error("Telegram did not confirm delivery to the verified private chat."), { code: "TELEGRAM_DELIVERY_UNVERIFIED" });
      }
    } catch (error) {
      await queue.recordDelivery({
        batchId: artifact.batch_id, artifactId: artifact.artifact_id, channel: "private_telegram",
        destinationRef: String(privateDestination.chatId), status: "failed", idempotencyKey,
        errorCode: String(error?.code || "TELEGRAM_SEND_FAILED").slice(0,100)
      });
      throw error;
    }
    await queue.recordDelivery({
      batchId: artifact.batch_id, artifactId: artifact.artifact_id, channel: "private_telegram",
      destinationRef: String(privateDestination.chatId), status: "sent", idempotencyKey,
      providerMessageId: String(delivery.messageId)
    });
    return { stored, artifact, delivery, qa, alreadyDelivered: false };
  }

  return Object.freeze({ enqueueBatch, runOne, finalizeDocument });
}
