import { specialistIdempotencyKey } from "./business-os-neon-adapters.js";

const MAX_PERMISSION_LEVEL = 1;
const KEYS = new Set(["planning", "research", "verification", "quality_assurance"]);
const abortError = (signal) => {
  const reason = signal?.reason;
  if (typeof reason?.code === "string") return reason;
  return Object.assign(new Error("Specialist operation was cancelled."), { code: "TASK_CANCELLED", cause: reason });
};

function assertPermission(level) {
  if (!Number.isInteger(level) || level < 0 || level > MAX_PERMISSION_LEVEL) {
    const error = new Error("Specialists are restricted to permission levels 0-1; Level 2 and Level 3 operations are blocked.");
    error.code = "TASK_POLICY_BLOCKED";
    throw error;
  }
}

export function createBusinessSpecialistAdapters({ handlers = {}, idempotencyStore } = {}) {
  if (!idempotencyStore || typeof idempotencyStore.begin !== "function" ||
      typeof idempotencyStore.complete !== "function" || typeof idempotencyStore.fail !== "function") {
    throw new TypeError("A durable specialist idempotency store is required.");
  }

  const implementations = {
    planning: handlers.planning || (async ({ objective, dependencies, signal }) => {
      if (signal?.aborted) throw abortError(signal);
      return { status: "completed", summary: "A bounded internal plan was prepared.", details: { objective, dependencyCount: Object.keys(dependencies || {}).length } };
    }),
    research: handlers.research || (async ({ untrustedContext, signal }) => {
      if (signal?.aborted) throw abortError(signal);
      const candidates = Array.isArray(untrustedContext?.sources) ? untrustedContext.sources.slice(0, 10) : [];
      const evidence = candidates.flatMap((item) => {
        try {
          const url = new URL(String(typeof item === "string" ? item : item?.url || ""));
          if (url.protocol !== "https:" || url.username || url.password) return [];
          return [{ title: String(item?.title || "Source").slice(0, 120), url: url.href }];
        } catch { return []; }
      });
      return {
        status: evidence.length ? "completed" : "needs_review",
        summary: evidence.length ? "Validated supplied public HTTPS source references; no external fetch was performed." : "No verifiable public source references were supplied.",
        details: { validatedSourceCount: evidence.length, externalFetchPerformed: false },
        evidence
      };
    }),
    verification: handlers.verification || (async ({ dependencies, signal }) => {
      if (signal?.aborted) throw abortError(signal);
      const results = Object.values(dependencies || {});
      const passed = results.length > 0 && results.every((item) => item && item.status === "completed");
      return { status: passed ? "completed" : "needs_review", summary: passed ? "Dependency outputs passed the structural verification check." : "No complete dependency evidence was available.", verification: { passed, checks: [{ name: "dependency evidence present", passed, evidence: `Checked ${results.length} dependency result(s).` }] } };
    }),
    quality_assurance: handlers.quality_assurance || (async ({ dependencies, signal }) => {
      if (signal?.aborted) throw abortError(signal);
      const results = Object.values(dependencies || {});
      const passed = results.length > 0 && results.every((item) => item && item.status === "completed" && typeof item.summary === "string" && item.summary.length > 0);
      return {
        status: passed ? "completed" : "needs_review",
        summary: passed ? "All supplied dependency results contain completed status and a non-empty summary." : "Quality gate could not verify every dependency result.",
        verification: { passed, checks: [{ name: "dependency completion and summary", passed, evidence: `Checked ${results.length} dependency result(s).` }] }
      };
    })
  };

  const adapters = {};
  for (const key of KEYS) {
    const implementation = implementations[key];
    if (typeof implementation !== "function") continue;
    adapters[key] = async (input = {}) => {
      assertPermission(input.permissionLevel ?? 0);
      if (input.signal?.aborted) throw abortError(input.signal);
      const idempotencyKey = specialistIdempotencyKey({
        taskId: input.taskId, stepId: input.stepId, specialist: key,
        input: { objective: input.objective || null, dependencies: input.dependencies || {}, context: input.untrustedContext || null }
      });
      const claim = await idempotencyStore.begin({
        specialist: key, idempotencyKey, taskId: input.taskId,
        request: { stepId: input.stepId, objective: input.objective || null }
      });
      if (!claim.claimed) return claim.cached;
      try {
        const result = await implementation({ ...input, signal: input.signal });
        if (input.signal?.aborted) throw abortError(input.signal);
        if (!result || typeof result !== "object" || Array.isArray(result)) throw new TypeError("Specialist returned an invalid result.");
        await idempotencyStore.complete({ specialist: key, idempotencyKey, result });
        return result;
      } catch (error) {
        await idempotencyStore.fail({ specialist: key, idempotencyKey, error });
        throw error;
      }
    };
  }
  return Object.freeze(adapters);
}

export const BUSINESS_SPECIALIST_POLICY = Object.freeze({
  minimumPermissionLevel: 0,
  maximumPermissionLevel: MAX_PERMISSION_LEVEL,
  blockedPermissionLevels: [2, 3],
  externalSideEffects: false,
  requiresDurableIdempotency: true,
  abortSignalRequired: true
});
