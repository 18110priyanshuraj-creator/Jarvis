import crypto from "node:crypto";

const MAX_STEPS = 24;
const MAX_CONCURRENCY = 4;
const MAX_RETRIES = 3;
const MAX_TIMEOUT_MS = 120_000;
const TERMINAL = new Set(["COMPLETED", "FAILED", "BLOCKED", "DEAD_LETTER"]);
const SAFE_KEY = /^[a-z][a-z0-9_-]{1,63}$/;

const errorCode = (code, message) => Object.assign(new Error(message), { code });
const boundedInt = (value, min, max, fallback) => Number.isInteger(value) ? Math.min(max, Math.max(min, value)) : fallback;
const stableHash = (value) => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function validateOrchestrationPlan(plan) {
  if (!plan || !Array.isArray(plan.steps) || plan.steps.length < 1 || plan.steps.length > MAX_STEPS) {
    throw new TypeError(`Plan must contain 1 to ${MAX_STEPS} steps.`);
  }
  const ids = new Set();
  for (const step of plan.steps) {
    if (!step || typeof step.id !== "string" || !SAFE_KEY.test(step.id) || ids.has(step.id)) throw new TypeError("Step IDs must be unique safe identifiers.");
    ids.add(step.id);
    if (typeof step.specialist !== "string" || !SAFE_KEY.test(step.specialist)) throw new TypeError("Every step requires a registered specialist key.");
    if (!Number.isInteger(step.permissionLevel ?? 0) || (step.permissionLevel ?? 0) < 0 || (step.permissionLevel ?? 0) > 1) throw errorCode("TASK_POLICY_BLOCKED", "Only permission levels 0-1 are allowed; Level 2 and Level 3 operations are blocked.");
    if (step.timeoutMs != null && (!Number.isInteger(step.timeoutMs) || step.timeoutMs < 100 || step.timeoutMs > MAX_TIMEOUT_MS)) throw new TypeError("Worker timeout must be between 100 and 120000 ms.");
    if (step.maxRetries != null && (!Number.isInteger(step.maxRetries) || step.maxRetries < 0 || step.maxRetries > MAX_RETRIES)) throw new TypeError("Worker retries must be between 0 and 3.");
    if (step.dependsOn != null && (!Array.isArray(step.dependsOn) || step.dependsOn.some((id) => typeof id !== "string"))) throw new TypeError("dependsOn must be an array of step IDs.");
  }
  for (const step of plan.steps) for (const dep of step.dependsOn || []) {
    if (!ids.has(dep)) throw new TypeError(`Unknown dependency "${dep}" on step "${step.id}".`);
    if (dep === step.id) throw new TypeError("A step cannot depend on itself.");
  }
  const graph = new Map(plan.steps.map((step) => [step.id, step.dependsOn || []]));
  const visiting = new Set(), visited = new Set();
  function visit(id) {
    if (visiting.has(id)) throw errorCode("DEPENDENCY_CYCLE", "Task dependency graph contains a cycle.");
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dep of graph.get(id)) visit(dep);
    visiting.delete(id); visited.add(id);
  }
  for (const id of graph.keys()) visit(id);
  return { steps: plan.steps.map((step) => ({ ...step, dependsOn: [...(step.dependsOn || [])] })) };
}

function withTimeout(work, timeoutMs, controller) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort(errorCode("WORKER_TIMEOUT", "Specialist worker exceeded its execution deadline."));
      reject(errorCode("WORKER_TIMEOUT", "Specialist worker exceeded its execution deadline."));
    }, timeoutMs);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

export function createBusinessOrchestrator({
  specialists = {},
  persist = async () => {},
  deadLetterStore = { put: async () => {}, list: async () => [], remove: async () => {} },
  concurrency = MAX_CONCURRENCY,
  defaultTimeoutMs = 30_000,
  maxRetries = 2,
  baseBackoffMs = 250,
  maxBackoffMs = 8_000,
  random = Math.random,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => new Date()
} = {}) {
  const parallelism = boundedInt(concurrency, 1, MAX_CONCURRENCY, MAX_CONCURRENCY);
  const retryLimit = boundedInt(maxRetries, 0, MAX_RETRIES, 2);

  async function execute(planInput, { taskId = crypto.randomUUID(), signal } = {}) {
    const plan = validateOrchestrationPlan(planInput);
    const states = new Map(plan.steps.map((step) => [step.id, { id: step.id, specialist: step.specialist, status: "PENDING", attempts: 0, output: null, error: null }]));
    const outputs = new Map();
    const pending = new Map(plan.steps.map((step) => [step.id, step]));
    const active = new Map();
    let fatal = null;

    await persist({ type: "task.started", taskId, planHash: stableHash(plan), at: now().toISOString() });

    async function runStep(step) {
      const state = states.get(step.id);
      const worker = specialists[step.specialist];
      if (typeof worker !== "function") {
        state.status = "DEAD_LETTER";
        state.error = { code: "SPECIALIST_UNAVAILABLE", message: "Registered specialist handler is unavailable." };
        await deadLetterStore.put({ taskId, stepId: step.id, specialist: step.specialist, reason: state.error, attempts: 0, recoverable: true });
        await persist({ type: "step.dead_lettered", taskId, stepId: step.id, reason: state.error });
        return;
      }
      const retries = boundedInt(step.maxRetries, 0, retryLimit, retryLimit);
      const timeoutMs = boundedInt(step.timeoutMs, 100, MAX_TIMEOUT_MS, defaultTimeoutMs);
      for (let attempt = 0; attempt <= retries; attempt += 1) {
        if (signal?.aborted) throw signal.reason || errorCode("TASK_CANCELLED", "Task execution was cancelled.");
        state.status = "RUNNING"; state.attempts = attempt + 1;
        const controller = new AbortController();
        const abortFromParent = () => controller.abort(signal.reason);
        signal?.addEventListener("abort", abortFromParent, { once: true });
        await persist({ type: "step.started", taskId, stepId: step.id, attempt: attempt + 1, at: now().toISOString() });
        try {
          const input = {
            taskId, stepId: step.id, attempt: attempt + 1, permissionLevel: step.permissionLevel ?? 0,
            objective: plan.objective || plan.goal || null,
            dependencies: Object.fromEntries((step.dependsOn || []).map((id) => [id, outputs.get(id)])),
            signal: controller.signal,
            untrustedContext: step.context ?? null
          };
          const result = await withTimeout(Promise.resolve().then(() => worker(input)), timeoutMs, controller);
          if (controller.signal.aborted) throw controller.signal.reason || errorCode("WORKER_ABORTED", "Worker aborted.");
          outputs.set(step.id, result);
          state.status = "COMPLETED"; state.output = result;
          await persist({ type: "step.completed", taskId, stepId: step.id, attempt: attempt + 1 });
          return;
        } catch (error) {
          const code = error?.code || "SPECIALIST_FAILED";
          state.error = { code, message: code === "WORKER_TIMEOUT" ? "Worker timed out." : "Specialist execution failed." };
          await persist({ type: "step.failed", taskId, stepId: step.id, attempt: attempt + 1, code });
          if (attempt < retries && code !== "TASK_CANCELLED" && code !== "TASK_POLICY_BLOCKED") {
            state.status = "RETRY_WAIT";
            const exponential = Math.min(maxBackoffMs, baseBackoffMs * (2 ** attempt));
            const jittered = Math.max(0, Math.round(exponential * (0.5 + random())));
            await sleep(jittered);
            continue;
          }
          state.status = "DEAD_LETTER";
          await deadLetterStore.put({ taskId, stepId: step.id, specialist: step.specialist, reason: state.error, attempts: attempt + 1, recoverable: true });
          await persist({ type: "step.dead_lettered", taskId, stepId: step.id, reason: state.error });
          return;
        } finally {
          signal?.removeEventListener("abort", abortFromParent);
        }
      }
    }

    while (pending.size || active.size) {
      if (signal?.aborted) { fatal = signal.reason || errorCode("TASK_CANCELLED", "Task execution was cancelled."); break; }
      let scheduled = false;
      for (const [id, step] of pending) {
        if (active.size >= parallelism) break;
        const deps = (step.dependsOn || []).map((dep) => states.get(dep));
        if (deps.some((dep) => dep.status === "FAILED" || dep.status === "BLOCKED" || dep.status === "DEAD_LETTER")) {
          states.get(id).status = "BLOCKED";
          states.get(id).error = { code: "DEPENDENCY_FAILED", message: "A prerequisite step did not complete." };
          pending.delete(id); scheduled = true;
          await persist({ type: "step.blocked", taskId, stepId: id, code: "DEPENDENCY_FAILED" });
          continue;
        }
        if (!deps.every((dep) => dep.status === "COMPLETED")) continue;
        pending.delete(id); scheduled = true;
        const promise = runStep(step).catch((error) => { fatal = error; states.get(id).status = "FAILED"; }).finally(() => active.delete(id));
        active.set(id, promise);
      }
      if (active.size) await Promise.race(active.values());
      else if (pending.size && !scheduled) {
        fatal = errorCode("SCHEDULER_STALLED", "No runnable step remains; dependency state is inconsistent.");
        break;
      }
    }
    if (active.size) await Promise.allSettled(active.values());
    const steps = [...states.values()];
    const status = fatal ? "FAILED" : steps.some((step) => step.status === "DEAD_LETTER" || step.status === "BLOCKED") ? "NEEDS_RECOVERY" : steps.every((step) => step.status === "COMPLETED") ? "COMPLETED" : "FAILED";
    await persist({ type: "task.finished", taskId, status, at: now().toISOString() });
    return { taskId, status, steps, outputs: Object.fromEntries(outputs), fatalCode: fatal?.code || null, concurrencyLimit: parallelism };
  }

  async function recoverDeadLetters({ limit = 10, maxRecoveryAttempts = 1, timeoutMs = 15_000, leaseSeconds = 300 } = {}) {
    const usesAtomicClaim = typeof deadLetterStore.claim === "function";
    const entries = usesAtomicClaim
      ? await deadLetterStore.claim({ limit: boundedInt(limit, 1, 50, 10), leaseSeconds: boundedInt(leaseSeconds, 1, 3600, 300) })
      : await deadLetterStore.list({ limit: boundedInt(limit, 1, 50, 10) });
    const attemptsAllowed = boundedInt(maxRecoveryAttempts, 1, 2, 1);
    const timeout = boundedInt(timeoutMs, 100, MAX_TIMEOUT_MS, 15_000);
    const recovered = [];
    for (const entry of entries) {
      const worker = specialists[entry.specialist];
      if (!entry.recoverable || typeof worker !== "function") continue;
      if ((entry.recoveryAttempts || 0) > attemptsAllowed) {
        if (typeof deadLetterStore.ignore === "function") await deadLetterStore.ignore(entry, "Bounded recovery attempt limit exhausted.");
        continue;
      }
      let success = false;
      for (let attempt = 1; attempt <= attemptsAllowed; attempt += 1) {
        const controller = new AbortController();
        try {
          const result = await withTimeout(Promise.resolve().then(() => worker({
            taskId: entry.taskId, stepId: entry.stepId, attempt: (entry.attempts || 0) + attempt,
            dependencies: {}, signal: controller.signal, recovery: true
          })), timeout, controller);
          await deadLetterStore.remove(entry);
          await persist({ type: "step.recovered", taskId: entry.taskId, stepId: entry.stepId, recoveryAttempt: attempt });
          recovered.push({ taskId: entry.taskId, stepId: entry.stepId, status: "RECOVERED", result });
          success = true;
          break;
        } catch (error) {
          if (!usesAtomicClaim) entry.recoveryAttempts = (entry.recoveryAttempts || 0) + 1;
          await deadLetterStore.put({ ...entry, recoveryAttempts: entry.recoveryAttempts, lastRecoveryError: error?.code || "RECOVERY_FAILED" });
          if (attempt < attemptsAllowed) await sleep(Math.min(maxBackoffMs, Math.max(0, Math.round(Math.min(maxBackoffMs, baseBackoffMs * (2 ** (attempt - 1))) * (0.5 + random())))));
        }
      }
      if (!success) recovered.push({ taskId: entry.taskId, stepId: entry.stepId, status: "STILL_FAILED", recoveryAttempts: entry.recoveryAttempts || 0 });
    }
    return { examined: entries.length, recovered };
  }

  return { execute, recoverDeadLetters, concurrencyLimit: parallelism };
}

export function createCanaryPromotionExecutor({
  adapter,
  enabled = false,
  maxCanaryPercent = 10,
  minSampleSize = 20,
  permissionFingerprint = async () => null,
  persist = async () => {},
  now = () => new Date()
} = {}) {
  const cap = boundedInt(maxCanaryPercent, 1, 10, 10);
  if (!adapter || typeof adapter.getState !== "function" || typeof adapter.setTraffic !== "function" || typeof adapter.saveLastKnownGood !== "function" || typeof adapter.getLastKnownGood !== "function") {
    throw new TypeError("Canary executor requires getState, setTraffic, saveLastKnownGood, and getLastKnownGood adapter functions.");
  }
  let lastKnownGood = null;

  async function promote({ candidateVersion, canaryPercent = 5, evaluation } = {}) {
    if (!enabled) throw errorCode("CANARY_DISABLED", "Canary execution is disabled.");
    if (typeof candidateVersion !== "string" || !/^[a-zA-Z0-9._-]{1,80}$/.test(candidateVersion)) throw new TypeError("Candidate version is invalid.");
    const percent = boundedInt(canaryPercent, 1, cap, 0);
    if (!percent || !evaluation?.promotionEligible || evaluation.regressionDetected || !evaluation.evidenceComplete) {
      throw errorCode("PROMOTION_GATE_FAILED", "Canary promotion requires complete, passing evaluation evidence.");
    }
    const beforePermissions = await permissionFingerprint();
    if (typeof beforePermissions !== "string" || beforePermissions.length < 8) throw errorCode("PERMISSION_EVIDENCE_MISSING", "A stable permission fingerprint is required before canary promotion.");
    const current = await adapter.getState();
    if (!current?.stableVersion || !current?.activeVersion) throw errorCode("RELEASE_STATE_INVALID", "Release state is missing stable or active version.");
    lastKnownGood = { stableVersion: current.stableVersion, activeVersion: current.activeVersion, trafficPercent: current.trafficPercent ?? 100, permissionFingerprint: beforePermissions, capturedAt: now().toISOString() };
    await adapter.saveLastKnownGood(lastKnownGood);
    await adapter.setTraffic({ version: candidateVersion, percent, mode: "canary" });
    const afterPermissions = await permissionFingerprint();
    if (typeof afterPermissions !== "string" || beforePermissions !== afterPermissions) {
      await adapter.setTraffic({ version: lastKnownGood.stableVersion, percent: 100, mode: "rollback" });
      const rollbackPermissions = await permissionFingerprint();
      if (typeof adapter.recordRollback === "function") await adapter.recordRollback({ candidateVersion, restoredVersion: lastKnownGood.stableVersion, reason: "PERMISSION_DRIFT", permissionFingerprint: beforePermissions, permissionUnchanged: rollbackPermissions === beforePermissions });
      await persist({ type: "canary.permission_drift_rollback", candidateVersion, rollbackPermissionsUnchanged: rollbackPermissions === beforePermissions, at: now().toISOString() });
      throw errorCode("PERMISSION_DRIFT", "Canary was rolled back because permission configuration changed.");
    }
    await persist({ type: "canary.started", candidateVersion, percent, stableVersion: lastKnownGood.stableVersion, at: now().toISOString() });
    return { status: "CANARY", candidateVersion, canaryPercent: percent, stableVersion: lastKnownGood.stableVersion, permissionExpansion: false };
  }

  async function rollback({ reason = "REGRESSION_DETECTED" } = {}) {
    if (!enabled) throw errorCode("CANARY_DISABLED", "Canary execution is disabled.");
    if (!lastKnownGood) lastKnownGood = await adapter.getLastKnownGood();
    if (!lastKnownGood?.stableVersion) throw errorCode("NO_KNOWN_GOOD_VERSION", "No persisted last-known-good release is available.");
    const beforePermissions = await permissionFingerprint();
    if (typeof beforePermissions !== "string" || beforePermissions.length < 8) throw errorCode("PERMISSION_EVIDENCE_MISSING", "A stable permission fingerprint is required before rollback.");
    if (lastKnownGood.permissionFingerprint && beforePermissions !== lastKnownGood.permissionFingerprint) throw errorCode("PERMISSION_DRIFT", "Current permissions differ from the persisted last-known-good fingerprint; automatic rollback is blocked.");
    await adapter.setTraffic({ version: lastKnownGood.stableVersion, percent: 100, mode: "rollback" });
    const afterPermissions = await permissionFingerprint();
    if (typeof afterPermissions !== "string" || beforePermissions !== afterPermissions) throw errorCode("PERMISSION_DRIFT", "Rollback changed permission configuration; manual intervention is required.");
    if (typeof adapter.recordRollback === "function") await adapter.recordRollback({ candidateVersion: lastKnownGood.candidateVersion || null, restoredVersion: lastKnownGood.stableVersion, reason: String(reason).slice(0, 120), permissionFingerprint: beforePermissions, permissionUnchanged: afterPermissions === beforePermissions });
    await persist({ type: "canary.rolled_back", restoredVersion: lastKnownGood.stableVersion, reason: String(reason).slice(0, 120), at: now().toISOString() });
    return { status: "ROLLED_BACK", restoredVersion: lastKnownGood.stableVersion, permissionExpansion: false };
  }

  async function evaluateAndRollback(evaluation) {
    if (evaluation?.regressionDetected) return rollback({ reason: "EVALUATION_REGRESSION" });
    return { status: "NO_ROLLBACK", reason: "No regression detected." };
  }

  return { promote, rollback, evaluateAndRollback };
}
