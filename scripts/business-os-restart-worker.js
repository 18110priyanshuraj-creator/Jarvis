import { neon } from "@neondatabase/serverless";
import { createNeonDeadLetterStore, createNeonCanaryStateStore } from "../services/business-os-neon-adapters.js";
import { createBusinessOrchestrator, createCanaryPromotionExecutor } from "../services/business-os-orchestrator.js";

const url = process.env.AGENT_OS_TEST_DATABASE_URL;
if (!url) throw new Error("AGENT_OS_TEST_DATABASE_URL is required for restart integration tests.");
const sql = neon(url);
const deadLetterStore = createNeonDeadLetterStore({ sql });
const canaryStore = createNeonCanaryStateStore({ sql });
const phase = process.argv[2];
const taskId = process.argv[3];
const candidateVersion = process.argv[4];
const permissionFingerprint = "restart-integration-permission-fingerprint";

if (phase === "seed") {
  await sql`
    INSERT INTO agent_os.agent_tasks(task_id, objective, task_type, status, priority, risk_level, permission_level, idempotency_key)
    VALUES (${taskId}::uuid, 'restart integration recovery fixture', 'general', 'NEEDS_RECOVERY', 50, 0, 0, ${"restart-test-" + taskId})
    ON CONFLICT (task_id) DO NOTHING
  `;
  await deadLetterStore.put({ taskId, stepId: "restart_step", specialist: "ops", reason: { code: "TEST_RECOVERY" }, attempts: 1, recoverable: true });
  let initial;
  try { initial = await canaryStore.getState(); }
  catch (error) {
    if (error.code !== "CANARY_STATE_UNINITIALIZED") throw error;
    await canaryStore.seedInitialState({ stableVersion: "integration-stable", permissionFingerprint });
    initial = await canaryStore.getState();
  }
  const canary = createCanaryPromotionExecutor({
    enabled: true, adapter: canaryStore, permissionFingerprint: async () => permissionFingerprint
  });
  await canary.promote({ candidateVersion, canaryPercent: 5, evaluation: { promotionEligible: true, regressionDetected: false, evidenceComplete: true } });
  process.stdout.write(JSON.stringify({ seeded: true, stableVersion: initial.stableVersion, candidateVersion }));
} else if (phase === "recover") {
  const orchestrator = createBusinessOrchestrator({
    deadLetterStore,
    maxRetries: 0,
    specialists: { ops: async ({ taskId: recoveredTaskId, signal }) => {
      if (signal.aborted) throw signal.reason;
      return { recoveredTaskId, status: "completed" };
    } }
  });
  const recovery = await orchestrator.recoverDeadLetters({ limit: 10, maxRecoveryAttempts: 1 });
  const canary = createCanaryPromotionExecutor({
    enabled: true, adapter: canaryStore, permissionFingerprint: async () => permissionFingerprint
  });
  const rollback = await canary.evaluateAndRollback({ regressionDetected: true });
  const state = await canaryStore.getState();
  const rows = await sql`SELECT status FROM agent_os.dead_letter_tasks WHERE task_id=${taskId}::uuid`;
  process.stdout.write(JSON.stringify({ recovery, rollback, state, deadLetterStatus: rows[0]?.status || null }));
} else {
  throw new Error("Unknown restart integration phase.");
}
