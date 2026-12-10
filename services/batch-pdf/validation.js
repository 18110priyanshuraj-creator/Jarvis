export const MAX_BATCH_DOCUMENTS = 30;
export const MAX_DOCUMENT_PAGES = 50;
export const MAX_BATCH_PAGES = MAX_BATCH_DOCUMENTS * MAX_DOCUMENT_PAGES;

export function validateBatchInput(input) {
  if (!input || typeof input.batchKey !== "string" || !/^[a-zA-Z0-9._:-]{8,160}$/.test(input.batchKey)) {
    throw Object.assign(new TypeError("batchKey must be 8-160 safe characters."), { code: "INVALID_BATCH_KEY" });
  }
  if (!Array.isArray(input.documents) || input.documents.length < 1 || input.documents.length > MAX_BATCH_DOCUMENTS) {
    throw Object.assign(new TypeError("A batch must contain 1-30 PDFs."), { code: "INVALID_BATCH_SIZE" });
  }
  const seen = new Set();
  let totalPages = 0;
  const documents = input.documents.map((doc, index) => {
    if (!doc || typeof doc.fileId !== "string" || doc.fileId.length < 3 || doc.fileId.length > 512) {
      throw Object.assign(new TypeError(`documents[${index}].fileId is invalid.`), { code: "INVALID_SOURCE_FILE" });
    }
    if (seen.has(doc.fileId)) throw Object.assign(new TypeError("Duplicate Drive file IDs are not allowed in one batch."), { code: "DUPLICATE_SOURCE_FILE" });
    seen.add(doc.fileId);
    if (typeof doc.name !== "string" || !doc.name.toLowerCase().endsWith(".pdf") || doc.name.length > 255) {
      throw Object.assign(new TypeError(`documents[${index}].name must be a PDF filename.`), { code: "INVALID_PDF_NAME" });
    }
    if (!Number.isInteger(doc.pageCount) || doc.pageCount < 1 || doc.pageCount > MAX_DOCUMENT_PAGES) {
      throw Object.assign(new TypeError(`documents[${index}].pageCount must be between 1 and 50.`), { code: "INVALID_PAGE_COUNT" });
    }
    if (doc.sha256 != null && !/^[a-f0-9]{64}$/i.test(doc.sha256)) {
      throw Object.assign(new TypeError(`documents[${index}].sha256 must be a SHA-256 hex digest.`), { code: "INVALID_SHA256" });
    }
    totalPages += doc.pageCount;
    return { fileId: doc.fileId, name: doc.name, pageCount: doc.pageCount, sha256: doc.sha256?.toLowerCase() || null };
  });
  if (totalPages > MAX_BATCH_PAGES) throw Object.assign(new TypeError("Batch page ceiling exceeded."), { code: "BATCH_PAGE_LIMIT" });
  return { batchKey: input.batchKey, documents, totalPages, metadata: input.metadata && typeof input.metadata === "object" ? input.metadata : {} };
}

export function validateExtractedQuestions(questions, pageNumber) {
  if (!Array.isArray(questions)) throw Object.assign(new TypeError("Vision extraction must return a questions array."), { code: "INVALID_VISION_OUTPUT" });
  let previousSequence = 0;
  return questions.map((question, index) => {
    if (!question || !Number.isInteger(question.sequenceNo) || question.sequenceNo < 1 ||
        typeof question.questionKind !== "string" || !["typed", "handwritten", "mixed", "unknown"].includes(question.questionKind) ||
        !question.sourceRegion || typeof question.sourceRegion !== "object" ||
        !question.visualContent || typeof question.visualContent !== "object" ||
        !["checked_no_solution_scribbles", "excluded_teacher_scribbles", "ambiguous"].includes(question.annotationReviewStatus)) {
      throw Object.assign(new TypeError(`Invalid extracted question at page ${pageNumber}, item ${index + 1}.`), { code: "INVALID_QUESTION_RECORD" });
    }
    if (question.sequenceNo <= previousSequence) throw Object.assign(new TypeError("Question sequence numbers must be strictly increasing on each page."), { code: "QUESTION_SEQUENCE_INVALID" });
    previousSequence = question.sequenceNo;
    return { ...question, pageNumber, teacherAnnotationExcluded: question.annotationReviewStatus === "excluded_teacher_scribbles" };
  });
}

export function assertSafeSvg(svg) {
  if (typeof svg !== "string" || svg.length < 20 || svg.length > 2_000_000 || !/^\s*<svg\b/i.test(svg)) {
    throw Object.assign(new TypeError("SVG is malformed."), { code: "UNSAFE_SVG" });
  }
  const withoutNamespace = svg.replace(/xmlns=["']http:\/\/www\.w3\.org\/2000\/svg["']/gi, "");
  if (/<script\b|\bon[a-z]+\s*=|javascript:|<foreignObject\b|<!DOCTYPE|<!ENTITY|@import|url\s*\(\s*["']?(?:https?:|file:|data:|\/\/)|(?:href|src)\s*=\s*["'](?:https?:|data:|file:|\/\/)/i.test(withoutNamespace)) {
    throw Object.assign(new TypeError("SVG contains active or external content."), { code: "UNSAFE_SVG" });
  }
  return svg;
}

export function assertFinalPdfQa(result) {
  if (!result || result.visualQaPassed !== true || result.whiteBackground !== true ||
      result.sequenceValid !== true || result.mathLeakCount !== 0 ||
      !Number.isFinite(result.diagramFidelityMin) || result.diagramFidelityMin < 0.9) {
    throw Object.assign(new Error("Final PDF failed visual, sequence, math-rendering, background or diagram-fidelity QA."), { code: "FINAL_PDF_QA_FAILED", details: result || null });
  }
  return result;
}
