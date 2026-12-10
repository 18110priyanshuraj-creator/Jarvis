import { setTimeout as delay } from "node:timers/promises";

const PHASES = Object.freeze([1, 2, 3, 4]);

function boundedInteger(value, fallback, min, max) {
  const parsed = Number(value);
  return Number.isInteger(parsed) ? Math.max(min, Math.min(max, parsed)) : fallback;
}

export function validateBatchPdfWorkerConfig(env = process.env) {
  const required = [
    "AGENT_OS_DATABASE_URL",
    "GEMINI_API_KEY",
    "GOOGLE_OAUTH_CLIENT_ID",
    "GOOGLE_OAUTH_CLIENT_SECRET",
    "GOOGLE_OAUTH_REFRESH_TOKEN",
    "GOOGLE_DRIVE_PRIVATE_FOLDER_ID",
    "TELEGRAM_BOT_TOKEN",
    "TELEGRAM_PRIVATE_CHAT_ID"
  ];
  const missing = required.filter((name) => !String(env[name] || "").trim());
  if (missing.length) {
    throw Object.assign(new Error("Batch PDF worker configuration is incomplete: " + missing.join(", ")), {
      code: "WORKER_CONFIG_MISSING",
      missing
    });
  }
  if (env.BATCH_PDF_WORKER_ENABLED !== "true") {
    throw Object.assign(new Error("Set BATCH_PDF_WORKER_ENABLED=true explicitly to start the worker."), {
      code: "WORKER_DISABLED"
    });
  }
  return Object.freeze({
    concurrency: boundedInteger(env.BATCH_PDF_WORKER_CONCURRENCY, 2, 1, 8),
    pollIntervalMs: boundedInteger(env.BATCH_PDF_WORKER_POLL_MS, 1500, 250, 30000),
    leaseSeconds: boundedInteger(env.BATCH_PDF_WORKER_LEASE_SECONDS, 300, 60, 1800),
    workerId: String(env.BATCH_PDF_WORKER_ID || `batch-pdf-${process.pid}`).slice(0, 120)
  });
}

export function createBatchPdfWorker({
  queue,
  pipeline,
  config,
  onEvent = async () => {},
  onError = (error) => process.stderr.write(`[batch-pdf-worker] ${error?.code || error?.name || "ERROR"}\n`)
} = {}) {
  if (!queue || typeof queue.renewLease !== "function" ||
      typeof queue.claimNextFinalization !== "function" ||
      typeof queue.renewFinalizationLease !== "function" ||
      typeof queue.completeFinalization !== "function" ||
      typeof queue.releaseFinalization !== "function") {
    throw new TypeError("Worker requires a queue with lease and finalization methods.");
  }
  if (!pipeline || typeof pipeline.runOne !== "function" || typeof pipeline.finalizeDocument !== "function") {
    throw new TypeError("Worker requires the batch PDF pipeline.");
  }
  if (!config || !Number.isInteger(config.concurrency) || config.concurrency < 1 || config.concurrency > 8) {
    throw new TypeError("Worker config concurrency must be 1-8.");
  }

  let stopping = false;
  let started = false;
  let donePromise;

  async function processPhase(phase, slot) {
    const workerId = `${config.workerId}-${slot}`.slice(0, 120);
    const taskController = new AbortController();
    const result = await pipeline.runOne({
      phase,
      workerId,
      signal: taskController.signal,
      leaseSeconds: config.leaseSeconds,
      onClaim: async (job) => {
        let renewing = false;
        let leaseLost = false;
        const intervalMs = Math.max(5, Math.min(config.heartbeatIntervalMs || Math.floor(config.leaseSeconds * 1000 / 3), Math.floor(config.leaseSeconds * 1000 / 2)));
        const timer = setInterval(async () => {
          if (renewing || leaseLost) return;
          renewing = true;
          try {
            await queue.renewLease({ jobId: job.job_id, workerId, leaseSeconds: config.leaseSeconds });
          } catch (error) {
            leaseLost = true;
            taskController.abort(Object.assign(new Error("Worker lost its durable job lease."), {
              code: "JOB_LEASE_LOST",
              cause: error
            }));
            await onEvent({ type: "lease.lost", jobId: job.job_id, phase });
          } finally {
            renewing = false;
          }
        }, intervalMs);
        timer.unref?.();
        await onEvent({ type: "job.claimed", jobId: job.job_id, phase, workerId });
        return async () => clearInterval(timer);
      }
    });
    if (result?.claimed) await onEvent({ type: "job.processed", phase, workerId, completed: result.completed, needsReview: result.needsReview });
    return Boolean(result?.claimed);
  }

  async function processFinalization(slot) {
    const workerId = `${config.workerId}-finalize-${slot}`.slice(0, 120);
    const claim = await queue.claimNextFinalization({ workerId, leaseSeconds: config.leaseSeconds });
    if (!claim) return false;
    let renewing = false;
    let leaseLost = false;
    const finalizeController = new AbortController();
    const heartbeat = setInterval(async () => {
      if (renewing || leaseLost) return;
      renewing = true;
      try { await queue.renewFinalizationLease({ documentId: claim.document_id, workerId }); }
      catch (error) { leaseLost = true; finalizeController.abort(Object.assign(new Error("Finalization lease was lost."), { code: "FINALIZATION_LEASE_LOST", cause: error })); await onError(finalizeController.signal.reason, { documentId: claim.document_id }); }
      finally { renewing = false; }
    }, Math.max(5, Math.floor(config.leaseSeconds * 1000 / 3)));
    heartbeat.unref?.();
    try {
      await pipeline.finalizeDocument({ documentId: claim.document_id, signal: finalizeController.signal });
      await queue.completeFinalization({ documentId: claim.document_id, workerId });
      await onEvent({ type: "document.delivered", documentId: claim.document_id, workerId });
    } catch (error) {
      await queue.releaseFinalization({ documentId: claim.document_id, workerId, error });
      await onError(error, { documentId: claim.document_id, workerId, phase: "delivery" });
    } finally {
      clearInterval(heartbeat);
    }
    return true;
  }

  async function workerLoop(slot) {
    while (!stopping) {
      let didWork = false;
      for (const phase of PHASES) {
        if (stopping) break;
        try {
          didWork = (await processPhase(phase, slot)) || didWork;
        } catch (error) {
          await onError(error, { phase, slot });
        }
      }
      if (!stopping) {
        try {
          didWork = (await processFinalization(slot)) || didWork;
        } catch (error) {
          await onError(error, { phase: "finalization", slot });
        }
      }
      if (!didWork && !stopping) await delay(config.pollIntervalMs);
    }
  }

  function start() {
    if (started) throw new Error("Batch PDF worker has already been started.");
    started = true;
    donePromise = Promise.all(Array.from({ length: config.concurrency }, (_, index) => workerLoop(index + 1)));
    return donePromise;
  }

  async function stop() {
    stopping = true;
    if (donePromise) await donePromise;
  }

  return Object.freeze({ start, stop, get stopping() { return stopping; } });
}
