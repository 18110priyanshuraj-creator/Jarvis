#!/usr/bin/env node
import "dotenv/config";
import { neon } from "@neondatabase/serverless";
import { createBatchPdfQueue } from "../services/batch-pdf/queue.js";
import { createBatchPdfPipeline } from "../services/batch-pdf/pipeline.js";
import { createProductionBatchPdfAdapters } from "../services/batch-pdf/production-adapters.js";
import { createBatchPdfWorker, validateBatchPdfWorkerConfig } from "../services/batch-pdf/worker.js";

async function main() {
  const [command, identifier] = process.argv.slice(2);
  if (command === "recover-dead-letter" || command === "recover-finalization") {
    if (process.env.BATCH_PDF_DEAD_LETTER_RECOVERY_ENABLED !== "true") throw new Error("Set BATCH_PDF_DEAD_LETTER_RECOVERY_ENABLED=true for an explicit operator recovery action.");
    if (!process.env.AGENT_OS_DATABASE_URL) throw new Error("AGENT_OS_DATABASE_URL is required.");
    if (!/^[0-9a-f-]{36}$/i.test(identifier || "")) throw new Error("Provide a valid job/document UUID.");
    const recoveryQueue = createBatchPdfQueue({ sql: neon(process.env.AGENT_OS_DATABASE_URL) });
    const result = command === "recover-dead-letter"
      ? await recoveryQueue.recoverDeadLetter({ jobId: identifier })
      : await recoveryQueue.recoverFinalizationDeadLetter({ documentId: identifier });
    process.stdout.write(JSON.stringify({ type: "dead_letter.recovered", command, result }) + "\\n");
    return;
  }
  if (command) throw new Error("Usage: node scripts/batch-pdf-worker.js | recover-dead-letter <job-uuid> | recover-finalization <document-uuid>");
  const config = validateBatchPdfWorkerConfig(process.env);
  const sql = neon(process.env.AGENT_OS_DATABASE_URL);
  const schema = await sql`SELECT to_regclass('agent_os.pdf_question_phase_jobs') AS phase_jobs_table, to_regclass('agent_os.pdf_question_documents') AS documents_table`;
  if (!schema[0]?.phase_jobs_table || !schema[0]?.documents_table) throw Object.assign(new Error("Batch PDF staging schema is missing; apply migration 0003 on the isolated staging branch first."), { code: "WORKER_SCHEMA_MISSING" });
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
