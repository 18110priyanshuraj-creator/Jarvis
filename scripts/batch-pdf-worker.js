#!/usr/bin/env node
import "dotenv/config";
import { neon } from "@neondatabase/serverless";
import { createBatchPdfQueue } from "../services/batch-pdf/queue.js";
import { createBatchPdfPipeline } from "../services/batch-pdf/pipeline.js";
import { createProductionBatchPdfAdapters } from "../services/batch-pdf/production-adapters.js";
import { createBatchPdfWorker, validateBatchPdfWorkerConfig } from "../services/batch-pdf/worker.js";

async function main() {
  const config = validateBatchPdfWorkerConfig(process.env);
  const sql = neon(process.env.AGENT_OS_DATABASE_URL);
  const queue = createBatchPdfQueue({ sql });
  const pipeline = createBatchPdfPipeline({ queue, adapters: createProductionBatchPdfAdapters({ queue }) });
  const worker = createBatchPdfWorker({
    queue,
    pipeline,
    config,
    onEvent: async (event) => process.stdout.write(JSON.stringify({ at: new Date().toISOString(), ...event }) + "\n"),
    onError: (error, context) => process.stderr.write(JSON.stringify({
      at: new Date().toISOString(),
      type: "worker.error",
      code: error?.code || "WORKER_ERROR",
      context
    }) + "\n")
  });

  let stopping = false;
  const shutdown = async (signal) => {
    if (stopping) return;
    stopping = true;
    process.stdout.write(JSON.stringify({ type: "worker.shutdown", signal }) + "\n");
    await worker.stop();
  };
  process.once("SIGTERM", () => { void shutdown("SIGTERM").then(() => process.exit(0)); });
  process.once("SIGINT", () => { void shutdown("SIGINT").then(() => process.exit(0)); });

  process.stdout.write(JSON.stringify({
    type: "worker.started",
    workerId: config.workerId,
    concurrency: config.concurrency,
    pollIntervalMs: config.pollIntervalMs,
    leaseSeconds: config.leaseSeconds
  }) + "\n");
  await worker.start();
}

main().catch((error) => {
  process.stderr.write(JSON.stringify({ type: "worker.start_failed", code: error?.code || "WORKER_START_FAILED", message: error?.message }) + "\n");
  process.exitCode = 1;
});
