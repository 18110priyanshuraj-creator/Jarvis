import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";

const worker = fileURLToPath(new URL("../scripts/business-os-restart-worker.js", import.meta.url));
const enabled = Boolean(process.env.AGENT_OS_TEST_DATABASE_URL);

function runWorker(phase, taskId, candidateVersion) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [worker, phase, taskId, candidateVersion], {
      env: process.env, stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code !== 0) return reject(new Error("Restart worker failed: " + stderr));
      try { resolve(JSON.parse(stdout)); } catch { reject(new Error("Restart worker returned invalid JSON: " + stdout + stderr)); }
    });
  });
}

test("Neon dead-letter recovery and canary rollback survive separate Node.js processes", { skip: !enabled }, async () => {
  const taskId = crypto.randomUUID();
  const candidate = "restart-" + crypto.randomUUID().slice(0, 8);
  const firstProcess = await runWorker("seed", taskId, candidate);
  assert.equal(firstProcess.seeded, true);
  const secondProcess = await runWorker("recover", taskId, candidate);
  assert.equal(secondProcess.recovery.recovered[0]?.status, "RECOVERED");
  assert.equal(secondProcess.deadLetterStatus, "resolved");
  assert.equal(secondProcess.rollback.status, "ROLLED_BACK");
  assert.equal(secondProcess.state.activeVersion, firstProcess.stableVersion);
});
