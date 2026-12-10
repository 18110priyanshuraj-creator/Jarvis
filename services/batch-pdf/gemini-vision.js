const endpoint = "https://generativelanguage.googleapis.com/v1beta/models/";

function apiKey() {
  const value = process.env.GEMINI_API_KEY;
  if (!value) throw Object.assign(new Error("GEMINI_API_KEY is required."), { code: "PROVIDER_CONFIG_MISSING" });
  return value;
}

async function call({ image, prompt, schema, signal, fetchImpl = fetch }) {
  const model = process.env.GEMINI_VISION_MODEL || "gemini-2.5-flash";
  const response = await fetchImpl(`${endpoint}${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey())}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    signal,
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: prompt }, { inlineData: { mimeType: "image/png", data: Buffer.from(image).toString("base64") } }] }],
      generationConfig: { responseMimeType: "application/json", responseSchema: schema, temperature: 0.1 }
    })
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(`Gemini HTTP ${response.status}`), { code: "GEMINI_HTTP_ERROR" });
  const raw = body.candidates?.[0]?.content?.parts?.map((part) => part.text || "").join("");
  if (!raw) throw new Error("Gemini returned no JSON.");
  try { return JSON.parse(raw); } catch { throw new Error("Gemini response JSON is malformed."); }
}

const regionSchema = {
  type: "OBJECT", required: ["x", "y", "width", "height"],
  properties: { x: { type: "NUMBER" }, y: { type: "NUMBER" }, width: { type: "NUMBER" }, height: { type: "NUMBER" } }
};

export function createGeminiVisionAdapter({ fetchImpl = fetch } = {}) {
  return Object.freeze({
    async extractQuestions({ image, pageNumber, documentPageCount, priorSequenceContext, signal }) {
      return call({
        image, signal, fetchImpl,
        prompt: `Image-only visual extraction; do not use OCR. Extract every student-facing question and subquestion in reading order. Exclude teacher solution scribbles. Continue global sequence numbering. Mark ambiguous ownership for review. Page ${pageNumber}/${documentPageCount}. Previous ledger: ${JSON.stringify(priorSequenceContext)}. Return source regions normalized to 0..1000.`,
        schema: {
          type: "OBJECT", required: ["questions"],
          properties: { questions: { type: "ARRAY", items: { type: "OBJECT", required: ["sequenceNo", "questionKind", "visualContent", "sourceRegion", "annotationReviewStatus"], properties: {
            sequenceNo: { type: "INTEGER" }, questionKind: { type: "STRING", enum: ["typed", "handwritten", "mixed", "unknown"] },
            visualContent: { type: "OBJECT", properties: { transcription: { type: "STRING" }, math: { type: "ARRAY", items: { type: "STRING" } }, subquestions: { type: "ARRAY", items: { type: "OBJECT" } } } },
            sourceRegion: regionSchema, annotationReviewStatus: { type: "STRING", enum: ["checked_no_solution_scribbles", "excluded_teacher_scribbles", "ambiguous"] }, confidence: { type: "NUMBER" }
          } } } }
        }
      });
    },
    async detectDiagrams({ image, pageNumber, schema, signal }) {
      return call({ image, signal, fetchImpl, prompt: `Detect student-facing question diagrams on page ${pageNumber}; ignore teacher solution sketches. Return normalized crop regions and question sequence numbers.`, schema });
    },
    async recreateDiagram({ image, diagram, attempt, signal }) {
      return call({
        image, signal, fetchImpl,
        prompt: `Recreate the described physics diagram as self-contained SVG, viewBox 0 0 1000 700, white background, crisp black geometry, labels and arrows faithful to source. No scripts or external resources. Attempt ${attempt + 1}. Description: ${diagram.description}. Region: ${JSON.stringify(diagram.sourceRegion)}. Return svg.`,
        schema: { type: "OBJECT", required: ["svg"], properties: { svg: { type: "STRING" } } }
      });
    },
    async cropRegion({ image, region, signal }) {
      const { execFile } = await import("node:child_process");
      const { promisify } = await import("node:util");
      const { mkdtemp, writeFile, readFile, rm } = await import("node:fs/promises");
      const os = await import("node:os"), path = await import("node:path");
      const dir = await mkdtemp(path.join(os.tmpdir(), "jarvis-crop-"));
      try {
        const src = path.join(dir, "src.png"), dst = path.join(dir, "crop.png");
        await writeFile(src, image, { mode: 0o600 });
        const script = "from PIL import Image\nimport sys\nim=Image.open(sys.argv[1]); x,y,w,h=map(float,sys.argv[2:]); W,H=im.size; im.crop((int(x*W/1000),int(y*H/1000),int((x+w)*W/1000),int((y+h)*H/1000))).save(sys.argv[3])";
        await promisify(execFile)("python3", ["-c", script, src, String(region.x), String(region.y), String(region.width), String(region.height), dst], { signal, timeout: 30000 });
        return new Uint8Array(await readFile(dst));
      } finally { await rm(dir, { recursive: true, force: true }); }
    },
    async verifyDiagram({ sourceCropPng, renderedPng, svg, signal }) {\n      const model = process.env.GEMINI_VISION_MODEL || "gemini-2.5-flash";\n      const response = await fetchImpl(`${endpoint}${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey())}`, {\n        method: "POST", headers: { "content-type": "application/json" }, signal,\n        body: JSON.stringify({ contents: [{ role: "user", parts: [\n          { text: `Compare the original cropped physics diagram with the reconstructed rendering. Judge topology, angles, lengths/relative proportions, arrows, labels, intersections and connectivity. Ignore color/background and minor antialiasing. Return a conservative semantic similarity score from 0 to 1; any material geometry or label mismatch must score below 0.90. SVG: ${svg.slice(0, 12000)}` },\n          { inlineData: { mimeType: "image/png", data: Buffer.from(sourceCropPng).toString("base64") } },\n          { inlineData: { mimeType: "image/png", data: Buffer.from(renderedPng).toString("base64") } }\n        ] }], generationConfig: { responseMimeType: "application/json", responseSchema: { type: "OBJECT", required: ["score", "findings"], properties: { score: { type: "NUMBER" }, findings: { type: "ARRAY", items: { type: "STRING" } } } }, temperature: 0.1 } })\n      });\n      const body = await response.json().catch(() => ({}));\n      if (!response.ok) throw Object.assign(new Error(`Gemini diagram verification HTTP ${response.status}`), { code: "GEMINI_VERIFIER_FAILED" });\n      const raw = body.candidates?.[0]?.content?.parts?.map((part) => part.text || "").join("");\n      let result; try { result = JSON.parse(raw || ""); } catch { throw Object.assign(new Error("Gemini diagram verification returned malformed JSON."), { code: "GEMINI_VERIFIER_FAILED" }); }\n      if (!Number.isFinite(result.score) || result.score < 0 || result.score > 1 || !Array.isArray(result.findings)) throw Object.assign(new Error("Gemini diagram verification returned an invalid result."), { code: "GEMINI_VERIFIER_FAILED" });\n      return result;\n    },\n    async auditCompleteness({ pageImage, pageNumber, pageCount, questions, previousPage, nextPage, checks, signal }) {
      return call({
        image: pageImage, signal, fetchImpl,
        prompt: `Audit page ${pageNumber}/${pageCount} against adjacent-page ledger. Checks: ${(checks || []).join(",")}. Current: ${JSON.stringify(questions)}; previous: ${JSON.stringify(previousPage)}; next: ${JSON.stringify(nextPage)}. Mark verified only with affirmative evidence of completeness; otherwise needs_review.`,
        schema: { type: "OBJECT", required: ["status", "missingQuestionSequences", "needsReviewSequences", "findings"], properties: {
          status: { type: "STRING", enum: ["verified", "needs_review"] },
          missingQuestionSequences: { type: "ARRAY", items: { type: "INTEGER" } },
          needsReviewSequences: { type: "ARRAY", items: { type: "INTEGER" } },
          findings: { type: "ARRAY", items: { type: "STRING" } }
        } }
      });
    }
  });
}
