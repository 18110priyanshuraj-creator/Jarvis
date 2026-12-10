import { test } from "node:test";
import assert from "node:assert/strict";
import { createBusinessSpecialistAdapters } from "../services/business-os-specialists.js";

function store() {
  const records = new Map();
  return {
    async begin(input) {
      const key = input.specialist + ":" + input.idempotencyKey;
      if (records.has(key)) {
        const prior = records.get(key);
        if (prior.status === "SUCCEEDED") return { claimed: false, cached: prior.result };
        const error = new Error("Replay blocked"); error.code = "IDEMPOTENCY_REPLAY_BLOCKED"; throw error;
      }
      records.set(key, { status: "STARTED" });
      return { claimed: true };
    },
    async complete(input) { records.set(input.specialist + ":" + input.idempotencyKey, { status: "SUCCEEDED", result: input.result }); },
    async fail(input) { records.set(input.specialist + ":" + input.idempotencyKey, { status: "FAILED", error: input.error }); }
  };
}

test("Level 1 specialist work is allowed and receives AbortSignal", async () => {
  let receivedSignal;
  const adapters = createBusinessSpecialistAdapters({
    idempotencyStore: store(),
    handlers: { research: async ({ signal }) => { receivedSignal = signal; return { status: "completed", summary: "bounded research" }; } }
  });
  const result = await adapters.research({ taskId: "00000000-0000-4000-8000-000000000001", stepId: "research_1", permissionLevel: 1, signal: new AbortController().signal });
  assert.equal(result.status, "completed");
  assert.ok(receivedSignal instanceof AbortSignal);
});

test("Level 2 and Level 3 operations are hard-blocked before handler or idempotency store", async () => {
  let calls = 0;
  const adapters = createBusinessSpecialistAdapters({ idempotencyStore: store(), handlers: { research: async () => { calls++; return { status: "completed" }; } } });
  for (const permissionLevel of [2, 3, -1]) {
    await assert.rejects(() => adapters.research({ taskId: "00000000-0000-4000-8000-000000000002", stepId: "research_2", permissionLevel }), { code: "TASK_POLICY_BLOCKED" });
  }
  assert.equal(calls, 0);
});

test("successful specialist execution is idempotent and returns its persisted result", async () => {
  let calls = 0;
  const adapters = createBusinessSpecialistAdapters({ idempotencyStore: store(), handlers: { research: async () => { calls++; return { status: "completed", summary: "one result" }; } } });
  const input = { taskId: "00000000-0000-4000-8000-000000000003", stepId: "research_3", permissionLevel: 0, objective: "inspect" };
  const first = await adapters.research(input);
  const second = await adapters.research(input);
  assert.deepEqual(second, first);
  assert.equal(calls, 1);
});

test("aborted work is rejected before invocation and never marked successful", async () => {
  let calls = 0;
  const adapters = createBusinessSpecialistAdapters({ idempotencyStore: store(), handlers: { research: async () => { calls++; return { status: "completed" }; } } });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(() => adapters.research({ taskId: "00000000-0000-4000-8000-000000000004", stepId: "research_4", signal: controller.signal }), { code: "TASK_CANCELLED" });
  assert.equal(calls, 0);
});
