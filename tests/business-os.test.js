import { test } from "node:test";
import assert from "node:assert/strict";
import { createBusinessTaskPlan, computeEvaluationSnapshot } from "../services/business-os.js";

test("read-only system and workflow tasks are planned with least privilege",()=>{
  const health=createBusinessTaskPlan({objective:"Show system health status"});
  assert.equal(health.taskType,"system_health");
  assert.equal(health.riskLevel,0);
  assert.equal(health.permissionLevel,0);
  assert.equal(health.status,"PLANNED");
  assert.equal(health.steps[0].status,"COMPLETED");
});

test("external and restricted operations are denied by default",()=>{
  const publish=createBusinessTaskPlan({objective:"Publish this content publicly"});
  assert.equal(publish.riskLevel,2);
  assert.equal(publish.status,"BLOCKED");
  const transfer=createBusinessTaskPlan({objective:"Transfer money to the supplier"});
  assert.equal(transfer.riskLevel,3);
  assert.equal(transfer.permissionLevel,3);
  assert.equal(transfer.status,"BLOCKED");
});

test("internal writes remain blocked until a reversible handler is verified",()=>{
  const task=createBusinessTaskPlan({objective:"Create a new business task"});
  assert.equal(task.riskLevel,1);
  assert.equal(task.status,"BLOCKED");
});

test("invalid objectives are rejected",()=>{
  assert.throws(()=>createBusinessTaskPlan({objective:"   "}),/objective/i);
  assert.throws(()=>createBusinessTaskPlan({objective:"x".repeat(1300)}),/objective/i);
});

test("evaluation requires a sufficient sample before promotion eligibility",()=>{
  const small=computeEvaluationSnapshot({totalRuns:4,completedRuns:4});
  assert.equal(small.promotionEligible,false);
  assert.equal(small.verifiedSuccessRate,100);
  const stable=computeEvaluationSnapshot({totalRuns:25,completedRuns:25,failedRuns:0,qaFailures:0});
  assert.equal(stable.promotionEligible,true);
  assert.equal(stable.automaticPromotion,false);
  assert.equal(stable.automaticPermissionChanges,false);
});

test("regression signals block promotion",()=>{
  const snapshot=computeEvaluationSnapshot({totalRuns:10,completedRuns:7,failedRuns:2,timedOutRuns:1,qaFailures:1});
  assert.equal(snapshot.regressionDetected,true);
  assert.equal(snapshot.promotionEligible,false);
});
