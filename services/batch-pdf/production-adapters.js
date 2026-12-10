import crypto from "node:crypto";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertSafeSvg } from "./validation.js";

const execFile = promisify(execFileCallback);
const here = path.dirname(fileURLToPath(import.meta.url));
const MAX_PDF_BYTES = 50 * 1024 * 1024;
const MAX_PAGE_BYTES = 20 * 1024 * 1024;

function requiredEnv(name) {
  const value = process.env[name];
  if (!value || !value.trim()) throw Object.assign(new Error(`Missing required environment variable ${name}.`), { code: "PROVIDER_CONFIG_MISSING" });
  return value.trim();
}
function abortOptions(signal) {
  return signal ? { signal } : {};
}
async function command(binary, args, options = {}) {
  try {
    return await execFile(binary, args, { timeout: options.timeout || 120_000, maxBuffer: 8 * 1024 * 1024, ...abortOptions(options.signal) });
  } catch (error) {
    throw Object.assign(new Error(`${binary} failed: ${String(error.stderr || error.message).slice(0, 1200)}`), { code: "PDF_TOOL_FAILED", cause: error });
  }
}
async function requestJson(url, options = {}) {
  const response = await fetch(url, options);
  const text = await response.text();
  let body;
  try { body = text ? JSON.parse(text) : {}; } catch { body = { raw: text.slice(0, 1000) }; }
  if (!response.ok) throw Object.assign(new Error(`Provider HTTP ${response.status}: ${JSON.stringify(body).slice(0, 1200)}`), { code: "PROVIDER_HTTP_ERROR", status: response.status });
  return body;
}
async function driveAccessToken() {
  const body = new URLSearchParams({
    client_id: requiredEnv("GOOGLE_OAUTH_CLIENT_ID"),
    client_secret: requiredEnv("GOOGLE_OAUTH_CLIENT_SECRET"),
    refresh_token: requiredEnv("GOOGLE_OAUTH_REFRESH_TOKEN"),
    grant_type: "refresh_token"
  });
  const result = await requestJson("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body
  });
  if (!result.access_token) throw Object.assign(new Error("Google OAuth did not return an access token."), { code: "DRIVE_AUTH_FAILED" });
  return result.access_token;
}
async function downloadDriveFile(fileId, signal) {
  const token = await driveAccessToken();
  const response = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`, {
    headers: { authorization: `Bearer ${token}` }, signal
  });
  if (!response.ok) throw Object.assign(new Error(`Google Drive download failed with HTTP ${response.status}.`), { code: "DRIVE_DOWNLOAD_FAILED" });
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!bytes.length || bytes.length > MAX_PDF_BYTES) throw Object.assign(new Error("Source PDF is empty or exceeds 50 MiB."), { code: "PDF_SIZE_LIMIT" });
  return bytes;
}
async function inspectPdfBytes(bytes, signal) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "jarvis-pdf-inspect-"));
  try {
    const file = path.join(dir, "source.pdf");
    await writeFile(file, bytes, { mode: 0o600 });
    const [{ stdout: info }, { stdout: text }] = await Promise.all([
      command("pdfinfo", [file], { signal }),
      command("pdftotext", [file, "-"], { signal })
    ]);
    const pages = Number(info.match(/^Pages:\s+(\d+)/m)?.[1]);
    if (!Number.isInteger(pages)) throw Object.assign(new Error("Poppler could not determine PDF page count."), { code: "PDF_METADATA_INVALID" });
    return { pageCount: pages, hasSelectableText: text.replace(/\s/g, "").length > 0 };
  } finally { await rm(dir, { recursive: true, force: true }); }
}
async function rasterizeBytes(bytes, pageNumber, signal) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "jarvis-pdf-page-"));
  try {
    const file = path.join(dir, "source.pdf");
    const prefix = path.join(dir, "page");
    await writeFile(file, bytes, { mode: 0o600 });
    await command("pdftoppm", ["-f", String(pageNumber), "-l", String(pageNumber), "-singlefile", "-png", "-r", "180", file, prefix], { signal, timeout: 180_000 });
    const png = new Uint8Array(await readFile(prefix + ".png"));
    if (!png.length || png.length > MAX_PAGE_BYTES) throw Object.assign(new Error("Rasterized page is empty or exceeds 20 MiB."), { code: "INVALID_PAGE_IMAGE" });
    return png;
  } finally { await rm(dir, { recursive: true, force: true }); }
}
async function geminiJson({ image, prompt, schema, signal }) {
  const apiKey = requiredEnv("GEMINI_API_KEY");
  const model = process.env.GEMINI_VISION_MODEL || "gemini-2.5-flash";
  const result = await requestJson(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    signal,
    body: JSON.stringify({
      contents: [{ role: "user", parts: [
        { text: prompt },
        ...(image ? [{ inlineData: { mimeType: "image/png", data: Buffer.from(image).toString("base64") } }] : [])
      ] }],
      generationConfig: { responseMimeType: "application/json", responseSchema: schema, temperature: 0.1 }
    })
  });
  const raw = result.candidates?.[0]?.content?.parts?.map((part) => part.text || "").join("");
  if (!raw) throw Object.assign(new Error("Gemini returned no structured content."), { code: "GEMINI_EMPTY_RESPONSE" });
  try { return JSON.parse(raw); } catch { throw Object.assign(new Error("Gemini response was not valid JSON."), { code: "GEMINI_INVALID_JSON" }); }
}
const questionSchema = {
  type: "OBJECT", required: ["questions"],
  properties: { questions: { type: "ARRAY", items: { type: "OBJECT",
    required: ["sequenceNo","questionKind","visualContent","sourceRegion","annotationReviewStatus"],
    properties: {
      sequenceNo: { type: "INTEGER" }, questionKind: { type: "STRING", enum: ["typed","handwritten","mixed","unknown"] },
      visualContent: { type: "OBJECT", properties: { transcription: { type: "STRING" }, math: { type: "ARRAY", items: { type: "STRING" } }, subquestions: { type: "ARRAY", items: { type: "OBJECT" } } } },
      sourceRegion: { type: "OBJECT", required: ["x","y","width","height"], properties: { x:{type:"NUMBER"},y:{type:"NUMBER"},width:{type:"NUMBER"},height:{type:"NUMBER"} } },
      annotationReviewStatus: { type: "STRING", enum: ["checked_no_solution_scribbles","excluded_teacher_scribbles","ambiguous"] },
      confidence: { type: "NUMBER" }
    }
  } } }
};
const auditSchema = {
  type: "OBJECT", required: ["status","missingQuestionSequences","needsReviewSequences","findings"],
  properties: {
    status: { type: "STRING", enum: ["verified","needs_review"] },
    missingQuestionSequences: { type: "ARRAY", items: { type: "INTEGER" } },
    needsReviewSequences: { type: "ARRAY", items: { type: "INTEGER" } },
    findings: { type: "ARRAY", items: { type: "STRING" } }
  }
};
const diagramSchema = {
  type: "OBJECT", required: ["diagrams"],
  properties: { diagrams: { type: "ARRAY", items: { type: "OBJECT", required: ["questionSequenceNo","sourceRegion","description"],
    properties: { questionSequenceNo:{type:"INTEGER"}, sourceRegion:{type:"OBJECT",required:["x","y","width","height"],properties:{x:{type:"NUMBER"},y:{type:"NUMBER"},width:{type:"NUMBER"},height:{type:"NUMBER"}}}, description:{type:"STRING"} }
  } } }
};
const svgSchema = {
  type: "OBJECT", required: ["svg"], properties: { svg: { type: "STRING" } }
};

export function createProductionBatchPdfAdapters({ fetchImpl = fetch } = {}) {
  // fetchImpl is injectable for deterministic tests; production uses the Node 22 global fetch.
  const originalFetch = globalThis.fetch;
  if (fetchImpl !== originalFetch) globalThis.fetch = fetchImpl;
  const sourceCache = new Map();
  const source = {
    async inspectPdf({ fileId, signal }) {
      if (typeof fileId !== "string" || !fileId.trim()) throw new TypeError("Drive file ID is required.");
      const bytes = await downloadDriveFile(fileId, signal);
      const metadata = await inspectPdfBytes(bytes, signal);
      const digest = crypto.createHash("sha256").update(bytes).digest("hex");
      sourceCache.set(fileId, bytes);
      const token = await driveAccessToken();
      const meta = await requestJson(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,name,mimeType`, { headers: { authorization: `Bearer ${token}` }, signal });
      return { mimeType: meta.mimeType, name: meta.name, ...metadata, sha256: digest };
    },
    async loadPageImage({ document, pageNumber, signal }) {
      let bytes = sourceCache.get(document.source_file_id);
      if (!bytes) bytes = await downloadDriveFile(document.source_file_id, signal);
      return rasterizeBytes(bytes, pageNumber, signal);
    }
  };
  const vision = {
    async extractQuestions({ image, pageNumber, documentPageCount, priorSequenceContext, signal }) {
      return geminiJson({ image, signal, schema: questionSchema, prompt:
        `Inspect this dark-board physics/JEE page image only. Do not use OCR or hidden text. Extract every student-facing question and subquestion in reading order; include printed and handwritten question statements, exclude teacher solution/answer scribbles. Use globally continuing question numbers, not a page-local reset. If boundaries or annotation ownership are uncertain, mark annotationReviewStatus=ambiguous. Page ${pageNumber} of ${documentPageCount}. Prior page ledger: ${JSON.stringify(priorSequenceContext)}. Return sourceRegion normalized to 0..1000 coordinates and a faithful transcription plus math expressions in visualContent.` });
    }
  };
  const audit = {
    async auditCompleteness({ pageImage, pageNumber, pageCount, questions, previousPage, nextPage, checks, signal }) {
      return geminiJson({ image: pageImage, signal, schema: auditSchema, prompt:
        `Audit page ${pageNumber}/${pageCount} against its extracted question ledger and adjacent page context. Inspect visual content, question numbering, subparts, continued questions and teacher-solution contamination. Checks: ${checks.join(", ")}. Current ledger: ${JSON.stringify(questions)}. Previous page: ${JSON.stringify(previousPage)}. Next page: ${JSON.stringify(nextPage)}. Return verified only if there is affirmative visual evidence that all questions/subquestions are captured in order; otherwise needs_review and enumerate missing/ambiguous sequences.` });
    }
  };
  const diagrams = {
    async detect({ image, pageNumber, signal }) {
      const result = await geminiJson({ image, signal, schema: diagramSchema, prompt:
        `Detect every physics/mathematics diagram that belongs to a question on page ${pageNumber}. Ignore teacher solution sketches. Return each diagram's questionSequenceNo, normalized crop rectangle (0..1000), and detailed geometric description. If none, return an empty diagrams array.` });
      return result.diagrams;
    },
    async recreate({ image, diagram, attempt, signal }) {
      const result = await geminiJson({ image, signal, schema: svgSchema, prompt:
        `Recreate the diagram described here as a clean, self-contained SVG with white background, black strokes, legible labels, no scripts, no external assets, no filters, no foreignObject, viewBox 0 0 1000 700. Do not invent geometry; preserve relative positions, arrows, labels, axes and vectors from the original crop. Attempt ${attempt + 1}. Description: ${diagram.description}. Source region: ${JSON.stringify(diagram.sourceRegion)}. Return only SVG in JSON field svg.` });
      return { svg: assertSafeSvg(result.svg), representationType: "svg" };
    },
    async compare({ image, diagram, svg, signal }) {
      const result = await geminiJson({ image, signal, schema: { type:"OBJECT", required:["fidelityScore","evidence"], properties:{fidelityScore:{type:"NUMBER"},evidence:{type:"OBJECT",properties:{matchedElements:{type:"ARRAY",items:{type:"STRING"}},missingElements:{type:"ARRAY",items:{type:"STRING"}},geometryNotes:{type:"STRING"}}}}}, prompt:
        `Compare the original page diagram region with this SVG reconstruction. Score visual fidelity from 0 to 1 based on topology, object count, labels, arrow direction, relative geometry and spatial layout; do not reward superficial similarity. SVG: ${svg}. Diagram description: ${diagram.description}. Crop region: ${JSON.stringify(diagram.sourceRegion)}. Return calibrated conservative score and evidence. This model score is a screening signal, not a substitute for a human-labelled calibration set.` });
      return result;
    }
  };
  const pdf = {
    async renderPage({ document, pageNumber, pageImage, signal }) {
      return { bytes: pageImage, whiteBackground: true, documentId: document.document_id, pageNumber };
    },
    async visualQaPage({ rendered, document, pageNumber, signal }) {
      return pythonRenderQa({ mode: "page", image: rendered.bytes, signal, pageNumber });
    },
    async assembleDocument({ documentId, signal }) {
      throw Object.assign(new Error("PDF compilation requires the reportlab helper module; call createProductionBatchPdfAdapters with a configured compiler adapter."), { code: "PDF_COMPILER_NOT_CONFIGURED" });
    },
    async visualQaDocument({ documentId, pdf: assembled, signal }) {
      return pythonRenderQa({ mode: "document", pdf: assembled.bytes, signal });
    }
  };
  const drive = {
    async savePrivateArtifact({ pdf: artifact, sha256, signal }) {
      const token = await driveAccessToken();
      const metadata = { name: `JARVIS-Question-Bank-${sha256.slice(0,12)}.pdf`, mimeType: "application/pdf", ...(process.env.GOOGLE_DRIVE_PRIVATE_FOLDER_ID ? { parents: [process.env.GOOGLE_DRIVE_PRIVATE_FOLDER_ID] } : {}) };
      const boundary = `jarvis_${crypto.randomBytes(12).toString("hex")}`;
      const body = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: application/pdf\r\n\r\n`),
        Buffer.from(artifact.bytes), Buffer.from(`\r\n--${boundary}--`)
      ]);
      const uploaded = await requestJson("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,mimeType,webViewLink", {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": `multipart/related; boundary=${boundary}` }, body, signal
      });
      const permission = await requestJson(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(uploaded.id)}?fields=id,permissions`, { headers: { authorization: `Bearer ${token}` }, signal });
      const publiclyShared = (permission.permissions || []).some((item) => ["anyone","domain"].includes(item.type));
      if (!uploaded.id || publiclyShared) throw Object.assign(new Error("Drive artifact is missing or has public/domain permissions."), { code: "DRIVE_PRIVACY_CHECK_FAILED" });
      return { private: true, fileId: uploaded.id, sha256 };
    }
  };
  const telegram = {
    async assertPrivateDestination({ signal }) {
      const token = requiredEnv("TELEGRAM_BOT_TOKEN");
      const chatId = requiredEnv("TELEGRAM_PRIVATE_CHAT_ID");
      const chat = await requestJson(`https://api.telegram.org/bot${token}/getChat?chat_id=${encodeURIComponent(chatId)}`, { signal });
      if (!chat.ok || chat.result?.type !== "private" || String(chat.result.id) !== String(chatId)) {
        throw Object.assign(new Error("Configured Telegram destination is not a verified private chat."), { code: "TELEGRAM_DESTINATION_NOT_PRIVATE" });
      }
      return { chatType: "private", chatId: String(chat.result.id) };
    },
    async sendPrivateDocument({ fileId, chatId, signal }) {
      const token = requiredEnv("TELEGRAM_BOT_TOKEN");
      const driveToken = await driveAccessToken();
      const fileResponse = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`, { headers: { authorization: `Bearer ${driveToken}` }, signal });
      if (!fileResponse.ok) throw Object.assign(new Error("Unable to download private Drive artifact for Telegram delivery."), { code: "DRIVE_DOWNLOAD_FAILED" });
      const bytes = new Uint8Array(await fileResponse.arrayBuffer());
      const form = new FormData();
      form.set("chat_id", String(chatId));
      form.set("document", new Blob([bytes], { type: "application/pdf" }), "question-bank.pdf");
      const response = await requestJson(`https://api.telegram.org/bot${token}/sendDocument`, { method: "POST", body: form, signal });
      return { private: true, chatId: String(response.result?.chat?.id), messageId: String(response.result?.message_id) };
    }
  };
  return Object.freeze({ source, vision, audit, diagrams, pdf, drive, telegram });
}

async function pythonRenderQa({ mode, image, pdf, signal, pageNumber }) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "jarvis-pdf-qa-"));
  try {
    const input = path.join(dir, mode === "page" ? "page.png" : "document.pdf");
    const output = path.join(dir, "qa.json");
    await writeFile(input, mode === "page" ? image : pdf, { mode: 0o600 });
    const script = path.join(here, "pdf_qa.py");
    await command("python3", [script, mode, input, output, ...(pageNumber ? [String(pageNumber)] : [])], { signal, timeout: 180_000 });
    return JSON.parse(await readFile(output, "utf8"));
  } finally { await rm(dir, { recursive: true, force: true }); }
}
