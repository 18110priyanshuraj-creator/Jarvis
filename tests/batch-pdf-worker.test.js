import test from "node:test";
import assert from "node:assert/strict";
import { createBatchPdfWorker, validateBatchPdfWorkerConfig } from "../services/batch-pdf/worker.js";

const validEnv = {
  BATCH_PDF_WORKER_ENABLED: "true",
  AGENT_OS_DATABASE_URL: "postgres://staging",
  GEMINI_API_KEY: "test",
  GOOGLE_OAUTH_CLIENT_ID: "test",
  GOOGLE_OAUTH_CLIENT_SECRET: "test",
  GOOGLE_OAUTH_REFRESH_TOKEN: "test",
  GOOGLE_DRIVE_PRIVATE_FOLDER_ID: "private-folder",
  TELEGRAM_BOT_TOKEN: "test",
  TELEGRAM_PRIVATE_CHAT_ID: "12345"
};

test("worker config fails closed when provider/database settings are absent", () => {
  assert.throws(() => validateBatchPdfWorkerConfig({ ...validEnv, GEMINI_API_KEY: "" }), { code: "WORKER_CONFIG_MISSING" });
  assert.throws(() => validateBatchPdfWorkerConfig({ ...validEnv, BATCH_PDF_WORKER_ENABLED: "false" }), { code: "WORKER_DISABLED" });
  assert.equal(validateBatchPdfWorkerConfig(validEnv).concurrency, 2);
});

test("worker polls phases in order, renews active leases, finalizes, and drains on stop", async () => {
  const phases = [];
  let renewals = 0;
  let finalized = 0;
  let releaseFinalization = 0;
  const queue = {
    async renewLease() { renewals += 1; },
    async renewFinalizationLease() { renewals += 1; },
    async claimNextFinalization() { if (finalized) return null; finalized += 1; return { document_id: "doc-1" }; },
    async completeFinalization() {},
    async releaseFinalization() { releaseFinalization += 1; }
  };
  const pipeline = {
    async runOne({ phase, onClaim }) {
      phases.push(phase);
      if (phases.length === 1) {
        const release = await onClaim({ job_id: "job-1" });
        await new Promise((resolve) => setTimeout(resolve, 25));
        await release();
      }
      return { claimed: phases.length === 1, completed: true };
    },
    async finalizeDocument() {}
  };
  const worker = createBatchPdfWorker({
    queue, pipeline,
    config: { concurrency: 1, pollIntervalMs: 250, leaseSeconds: 60, heartbeatIntervalMs: 5, workerId: "test-worker" },
    onError: (error) => { throw error; }
  });
  const running = worker.start();
  await new Promise((resolve) => setTimeout(resolve, 20));
  await worker.stop();
  await running;
  assert.deepEqual(phases.slice(0, 4), [1, 2, 3, 4]);
  assert.equal(finalized, 1);
  assert.equal(releaseFinalization, 0);
  assert.ok(renewals >= 1, "active job lease must be renewed during long-running work");
  assert.equal(worker.stopping, true);
});

test("worker rejects incomplete queue contracts instead of running partially", () => {
  assert.throws(() => createBatchPdfWorker({
    queue: {}, pipeline: {}, config: { concurrency: 1 }
  }), /queue with lease and finalization methods/);
});
