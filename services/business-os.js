import crypto from "node:crypto";

const STATES = new Set(["CREATED","VALIDATED","PLANNED","QUEUED","RUNNING","VERIFYING","COMPLETED","FAILED","BLOCKED","CANCELLED","NEEDS_RECOVERY"]);
const DENY = /\b(?:transfer money|wire money|purchase|buy|checkout|pay|payment|delete (?:all|every|production|permanently)|drop database|truncate|grant admin|change admin(?:istrator)? privileges|disable security|export all user data|bulk message|mass message|publish publicly|post publicly|send to all|deploy to production)\b/i;
const EXTERNAL = /\b(?:publish|post|send|email|message|upload|deploy|merge|release|purchase|buy|pay|transfer|share externally|change permissions)\b/i;
const WRITE = /\b(?:create|update|save|modify|write|edit|schedule|add|remove)\b/i;
const READ_ONLY = new Set(["workflow_inventory","system_health","agent_registry","task_metrics"]);

const clean = (v, n) => typeof v === "string" ? v.normalize("NFKC").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0,n) : "";
const hash = (v) => crypto.createHash("sha256").update(String(v)).digest("hex");

function taskTypeFor(text) {
  const v = text.toLowerCase();
  if (/\b(workflow|scenario|automation)\b/.test(v) && /\b(list|inventory|status|inspect|show|count)\b/.test(v)) return "workflow_inventory";
  if (/\b(system|service|health|uptime|status|monitor)\b/.test(v)) return "system_health";
  if (/\b(agent|specialist|worker)\b/.test(v) && /\b(list|inventory|status|show)\b/.test(v)) return "agent_registry";
  if (/\b(metrics|performance|success rate|failure rate|task statistics)\b/.test(v)) return "task_metrics";
  return "general";
}

export function createBusinessTaskPlan(input = {}) {
  if (typeof input.objective !== "string" || input.objective.normalize("NFKC").trim().length > 1200) throw new TypeError("Task objective must contain 4 to 1,200 characters.");
  const objective = clean(input.objective, 1200);
  if (objective.length < 4) throw new TypeError("Task objective must contain 4 to 1,200 characters.");
  const risk = DENY.test(objective) ? 3 : EXTERNAL.test(objective) ? 2 : WRITE.test(objective) ? 1 : 0;
  const taskType = taskTypeFor(objective);
  const allowed = risk === 0;
  const agentKey = taskType === "workflow_inventory" || taskType === "system_health" || taskType === "task_metrics"
    ? "monitoring_reliability" : taskType === "agent_registry" ? "business_operations" : "master_orchestrator";
  return {
    objective, taskType, agentKey, riskLevel:risk, permissionLevel:risk,
    allowed, status:allowed ? "PLANNED" : "BLOCKED",
    policyReason:risk === 3 ? "Restricted operation: default deny." : risk === 2 ? "External side effect requires explicit allowlisting and approval." : risk === 1 ? "Internal write is not enabled until a reversible handler is verified." : "Read-only request accepted for planning.",
    steps:[
      {order:1,name:"Security and permission preflight",status:allowed?"COMPLETED":"BLOCKED"},
      {order:2,name:"Specialist execution",status:allowed?"PENDING":"SKIPPED"},
      {order:3,name:"Independent verification",status:allowed?"PENDING":"SKIPPED"}
    ]
  };
}

export function computeEvaluationSnapshot(input = {}) {
  const total=Math.max(0,Number(input.totalRuns)||0);
  const completed=Math.max(0,Number(input.completedRuns)||0);
  const verified=Math.max(0,Number(input.verifiedSuccessRuns)||0);
  const failed=Math.max(0,Number(input.failedRuns)||0);
  const timedOut=Math.max(0,Number(input.timedOutRuns)||0);
  const retried=Math.max(0,Number(input.retriedRuns)||0);
  const qaFailures=Math.max(0,Number(input.qaFailures)||0);
  const qaEvaluations=Math.max(0,Number(input.qaEvaluations)||0);
  const falseClaims=Math.max(0,Number(input.falseClaims)||0);
  const falseClaimEvaluations=Math.max(0,Number(input.falseClaimEvaluations)||0);
  const routingEvaluations=Math.max(0,Number(input.routingEvaluations)||0);
  const routingAccuracy=input.routingAccuracy==null?null:Math.max(0,Math.min(100,Number(input.routingAccuracy)||0));
  const successRate=total?Math.round(verified/total*10000)/100:null;
  const failureRate=total?Math.round((failed+timedOut)/total*10000)/100:null;
  const retryRate=total?Math.round(retried/total*10000)/100:null;
  const regressionDetected=total>=5&&(qaFailures>0||falseClaims>0||failureRate>=20||successRate<80||(routingAccuracy!==null&&routingAccuracy<90));
  const promotionEligible=total>=20&&successRate>=98&&failureRate<=2&&qaFailures===0&&falseClaims===0&&qaEvaluations>0&&falseClaimEvaluations>0&&routingEvaluations>0&&routingAccuracy>=98;
  return {
    totalRuns:total,completedRuns:completed,verifiedSuccessRuns:verified,failedRuns:failed,
    timedOutRuns:timedOut,retriedRuns:retried,qaFailures,qaEvaluations,falseClaims,
    falseClaimEvaluations,routingEvaluations,routingAccuracy,
    avgLatencyMs:Math.max(0,Number(input.avgLatencyMs)||0),
    estimatedCostUsd:Math.max(0,Number(input.estimatedCostUsd)||0),
    verifiedSuccessRate:successRate,failureRate,retryRate,regressionDetected,promotionEligible,
    automaticPromotion:false,automaticPermissionChanges:false,
    recommendation:regressionDetected?"Hold promotion and restore the last independently verified version.":"No regression signal in the available sample.",
    evidenceComplete:qaEvaluations>0&&falseClaimEvaluations>0&&routingEvaluations>0
  };
}

function sqlOrThrow(getSql) {
  const sql = typeof getSql === "function" ? getSql() : null;
  if (!sql) { const e = new Error("Agent OS database connection is not configured."); e.code="AGENT_OS_DATABASE_UNAVAILABLE"; throw e; }
  return sql;
}

export function createBusinessOsService({getSql=()=>null,isEnabled=()=>false,now=()=>new Date()}={}) {
  async function status() {
    const sql=sqlOrThrow(getSql);
    const rows=await sql`SELECT
      (SELECT COUNT(*)::int FROM agent_os.agent_registry) AS agents,
      (SELECT COUNT(*)::int FROM agent_os.workflow_registry) AS workflows,
      (SELECT COUNT(*)::int FROM agent_os.agent_tasks) AS tasks,
      (SELECT COUNT(*)::int FROM agent_os.agent_runs) AS runs,
      (SELECT COUNT(*)::int FROM agent_os.audit_events) AS audit_events,
      (SELECT COUNT(*)::int FROM agent_os.workflow_registry WHERE enabled AND external_status='active') AS enabled_workflows,
      (SELECT COUNT(*)::int FROM agent_os.workflow_registry WHERE NOT enabled) AS disabled_workflows`;
    return {enabled:Boolean(isEnabled()),executionMode:isEnabled()?"read-only-handlers-only":"disabled",database:"connected",...rows[0]};
  }

  async function createTask({objective,requesterId="jarvis-session",idempotencyKey=""}={}) {
    const sql=sqlOrThrow(getSql);
    const plan=createBusinessTaskPlan({objective});
    const key=hash(hash(requesterId)+":"+(clean(idempotencyKey,120)||plan.objective.toLowerCase()));
    const existing=await sql`SELECT task_id,status,objective,task_type,assigned_agent_key,created_at FROM agent_os.agent_tasks WHERE idempotency_key=${key} LIMIT 1`;
    if(existing.length) return {duplicate:true,task:existing[0]};
    const taskId=crypto.randomUUID();
    const created=now().toISOString();
    const statements=[
      sql`INSERT INTO agent_os.agent_tasks
        (task_id,objective,task_type,assigned_agent_key,required_capabilities,inputs,expected_outputs,status,priority,risk_level,permission_level,idempotency_key,timeout_seconds,max_retries,success_criteria,verification_method)
        VALUES (${taskId}::uuid,${plan.objective},${plan.taskType},${plan.agentKey},ARRAY['task_classification','bounded_planning'],
        ${JSON.stringify({source:"authenticated_jarvis_api",taskType:plan.taskType})}::jsonb,
        ${JSON.stringify({evidenceRequired:true})}::jsonb,${plan.status},50,${plan.riskLevel},${plan.permissionLevel},${key},300,2,
        ${JSON.stringify({actualServiceEvidenceRequired:true,noUnapprovedExternalEffects:true})}::jsonb,
        'Read back persisted task and verify actual Neon state.')`,
      ...plan.steps.map(s=>sql`INSERT INTO agent_os.task_steps(task_id,step_order,step_name,status) VALUES (${taskId}::uuid,${s.order},${s.name},${s.status})`),
      sql`INSERT INTO agent_os.audit_events(actor_type,actor_id,action,resource_type,resource_id,outcome,risk_level,details)
        VALUES ('jarvis_session',${hash(requesterId)},'task_created','agent_task',${taskId},${plan.allowed?"success":"blocked"},${plan.riskLevel},
        ${JSON.stringify({taskType:plan.taskType,agentKey:plan.agentKey,policyReason:plan.policyReason})}::jsonb)`
    ];
    try {
      await sql.transaction(statements);
    } catch (error) {
      if (error?.code === "23505") {
        const duplicate = await sql`SELECT task_id,status,objective,task_type,assigned_agent_key,created_at FROM agent_os.agent_tasks WHERE idempotency_key=${key} LIMIT 1`;
        if (duplicate.length) return { duplicate: true, task: duplicate[0] };
      }
      throw error;
    }
    return {duplicate:false,task:{task_id:taskId,objective:plan.objective,task_type:plan.taskType,assigned_agent_key:plan.agentKey,status:plan.status,risk_level:plan.riskLevel,permission_level:plan.permissionLevel,created_at:created},plan};
  }

  async function listTasks({limit=25,status=""}={}) {
    const sql=sqlOrThrow(getSql);
    const n=Math.max(1,Math.min(100,Number(limit)||25));
    const s=STATES.has(status)?status:"";
    return sql`SELECT task_id,objective,task_type,assigned_agent_key,status,priority,risk_level,permission_level,retry_count,created_at,updated_at,completed_at
      FROM agent_os.agent_tasks WHERE (${s}='' OR status=${s}) ORDER BY created_at DESC LIMIT ${n}`;
  }

  async function getTask(taskId) {
    const sql=sqlOrThrow(getSql);
    const rows=await sql`SELECT task_id,parent_task_id,objective,task_type,assigned_agent_key,required_capabilities,inputs,expected_outputs,result,status,priority,risk_level,permission_level,timeout_seconds,max_retries,retry_count,success_criteria,verification_method,error_code,error_message,created_at,updated_at,started_at,completed_at FROM agent_os.agent_tasks WHERE task_id=${taskId}::uuid LIMIT 1`;
    if(!rows.length) return null;
    const steps=await sql`SELECT step_id,step_order,step_name,assigned_agent_key,status,inputs,expected_output,outputs,started_at,completed_at FROM agent_os.task_steps WHERE task_id=${taskId}::uuid ORDER BY step_order`;
    return {...rows[0],steps};
  }

  async function dispatchReadOnly(taskId) {
    const sql=sqlOrThrow(getSql);
    if(!isEnabled()) { const e=new Error("Orchestrator execution is disabled until production readiness is approved.");e.code="ORCHESTRATOR_DISABLED";throw e; }
    const task=await getTask(taskId);
    if(!task) return null;
    if(!READ_ONLY.has(task.task_type)||task.risk_level!==0||task.permission_level!==0) { const e=new Error("Only registered read-only task handlers can be dispatched.");e.code="TASK_POLICY_BLOCKED";throw e; }
    if(!["PLANNED","QUEUED"].includes(task.status)) { const e=new Error("Task is not in a dispatchable state.");e.code="TASK_STATE_CONFLICT";throw e; }

    const runId=crypto.randomUUID();
    const started=now().toISOString();
    const claimed=await sql`
      WITH claimed AS (
        UPDATE agent_os.agent_tasks
        SET status='RUNNING',started_at=COALESCE(started_at,${started}),updated_at=${started}
        WHERE task_id=${taskId}::uuid AND status IN ('PLANNED','QUEUED')
        RETURNING task_id,assigned_agent_key
      ), inserted AS (
        INSERT INTO agent_os.agent_runs(run_id,task_id,agent_key,attempt_number,status,started_at)
        SELECT ${runId}::uuid,task_id,assigned_agent_key,1,'RUNNING',${started}
        FROM claimed
        RETURNING run_id
      )
      SELECT run_id FROM inserted
    `;
    if(!claimed.length) { const e=new Error("Task was claimed by another dispatcher or is no longer queued.");e.code="TASK_STATE_CONFLICT";throw e; }

    try {
      let result;
      if(task.task_type==="workflow_inventory") {
        const rows=await sql`SELECT platform,external_id,name,trigger_type,external_status,enabled FROM agent_os.workflow_registry ORDER BY platform,name`;
        result={evidenceType:"workflow_registry",count:rows.length,workflows:rows};
      } else if(task.task_type==="system_health") {
        const rows=await sql`SELECT DISTINCT ON(component_type,component_id) component_type,component_id,status,checked_at,latency_ms,details FROM agent_os.automation_health ORDER BY component_type,component_id,checked_at DESC`;
        result={evidenceType:"automation_health",count:rows.length,components:rows};
      } else if(task.task_type==="agent_registry") {
        const rows=await sql`SELECT agent_key,display_name,capabilities,status,permission_level FROM agent_os.agent_registry ORDER BY agent_key`;
        result={evidenceType:"agent_registry",count:rows.length,agents:rows};
      } else {
        const rows=await sql`SELECT status,COUNT(*)::int AS count FROM agent_os.agent_tasks GROUP BY status ORDER BY status`;
        result={evidenceType:"agent_task_status_counts",statuses:rows};
      }
      const finished=now().toISOString();
      await sql.transaction([
        sql`UPDATE agent_os.agent_tasks SET status='COMPLETED',result=${JSON.stringify(result)}::jsonb,updated_at=${finished},completed_at=${finished} WHERE task_id=${taskId}::uuid AND status='RUNNING'`,
        sql`UPDATE agent_os.task_steps SET status='COMPLETED',outputs=${JSON.stringify(result)}::jsonb,completed_at=${finished} WHERE task_id=${taskId}::uuid AND status IN ('PENDING','RUNNING')`,
        sql`UPDATE agent_os.agent_runs SET status='COMPLETED',completed_at=${finished},duration_ms=GREATEST(0,(EXTRACT(EPOCH FROM (${finished}::timestamptz-started_at))*1000)::bigint),metadata=${JSON.stringify({evidenceType:result.evidenceType})}::jsonb WHERE run_id=${runId}::uuid`,
        sql`INSERT INTO agent_os.audit_events(actor_type,actor_id,action,resource_type,resource_id,outcome,risk_level,details)
          VALUES('quality_assurance','read_only_verifier','task_verified','agent_task',${taskId},'success',0,${JSON.stringify({runId,evidenceType:result.evidenceType})}::jsonb)`
      ]);
      return {taskId,runId,status:"COMPLETED",result};
    } catch(error) {
      const finished=now().toISOString();
      await sql.transaction([
        sql`UPDATE agent_os.agent_tasks SET status='FAILED',error_code='READ_ONLY_HANDLER_FAILED',error_message='Read-only handler failed; no external side effect was attempted.',updated_at=${finished},completed_at=${finished} WHERE task_id=${taskId}::uuid`,
        sql`UPDATE agent_os.agent_runs SET status='FAILED',error_code='READ_ONLY_HANDLER_FAILED',error_message='Read-only handler failed.',completed_at=${finished} WHERE run_id=${runId}::uuid`,
        sql`INSERT INTO agent_os.audit_events(actor_type,actor_id,action,resource_type,resource_id,outcome,risk_level,details)
          VALUES('master_orchestrator','jarvis','read_only_task_failed','agent_task',${taskId},'failure',0,${JSON.stringify({runId,errorName:error?.name||"Error"})}::jsonb)`
      ]);
      throw error;
    }
  }

  async function evaluations({persist=false}={}) {
    const sql=sqlOrThrow(getSql);
    const rows=await sql`SELECT ar.agent_key,
      COUNT(*)::int AS total_runs,
      COUNT(*) FILTER(WHERE ar.status='COMPLETED')::int AS completed_runs,
      COUNT(*) FILTER(WHERE ar.status='COMPLETED' AND EXISTS(
        SELECT 1 FROM agent_os.audit_events ae
        WHERE ae.resource_type='agent_task' AND ae.resource_id=ar.task_id::text
          AND ae.action='task_verified' AND ae.outcome='success'
      ))::int AS verified_success_runs,
      COUNT(*) FILTER(WHERE ar.status='FAILED')::int AS failed_runs,
      COUNT(*) FILTER(WHERE ar.status='TIMED_OUT')::int AS timed_out_runs,
      COUNT(*) FILTER(WHERE ar.attempt_number>1)::int AS retried_runs,
      COALESCE(AVG(ar.duration_ms),0)::int AS avg_latency_ms,
      COALESCE(SUM(ar.estimated_cost_usd),0)::numeric(12,6) AS estimated_cost_usd,
      (SELECT COUNT(*)::int FROM agent_os.agent_evaluations e WHERE e.agent_key=ar.agent_key AND e.evaluation_type IN ('qa','quality_assurance')) AS qa_evaluations,
      (SELECT COUNT(*)::int FROM agent_os.agent_evaluations e WHERE e.agent_key=ar.agent_key AND e.evaluation_type IN ('qa','quality_assurance') AND e.passed=false) AS qa_failures,
      (SELECT COUNT(*)::int FROM agent_os.agent_evaluations e WHERE e.agent_key=ar.agent_key AND e.evaluation_type='false_claim') AS false_claim_evaluations,
      (SELECT COUNT(*)::int FROM agent_os.agent_evaluations e WHERE e.agent_key=ar.agent_key AND e.evaluation_type='false_claim' AND e.passed=false) AS false_claims,
      (SELECT COUNT(*)::int FROM agent_os.agent_evaluations e WHERE e.agent_key=ar.agent_key AND e.evaluation_type='routing_accuracy') AS routing_evaluations,
      (SELECT AVG(e.score)::numeric(5,2) FROM agent_os.agent_evaluations e WHERE e.agent_key=ar.agent_key AND e.evaluation_type='routing_accuracy' AND e.score IS NOT NULL) AS routing_accuracy
      FROM agent_os.agent_runs ar GROUP BY ar.agent_key ORDER BY ar.agent_key`;
    const results=rows.map(r=>({agentKey:r.agent_key,...computeEvaluationSnapshot({
      totalRuns:r.total_runs,completedRuns:r.completed_runs,verifiedSuccessRuns:r.verified_success_runs,
      failedRuns:r.failed_runs,timedOutRuns:r.timed_out_runs,retriedRuns:r.retried_runs,
      avgLatencyMs:r.avg_latency_ms,estimatedCostUsd:r.estimated_cost_usd,
      qaEvaluations:r.qa_evaluations,qaFailures:r.qa_failures,
      falseClaimEvaluations:r.false_claim_evaluations,falseClaims:r.false_claims,
      routingEvaluations:r.routing_evaluations,routingAccuracy:r.routing_accuracy
    })}));
    if(persist) for(const r of results) await sql`INSERT INTO agent_os.agent_evaluations(agent_key,evaluator_agent_key,evaluation_type,score,passed,metrics,feedback) VALUES(${r.agentKey},'quality_assurance','periodic_runtime_evaluation',${r.verifiedSuccessRate},${r.promotionEligible},${JSON.stringify(r)}::jsonb,${r.recommendation})`;
    return {generatedAt:now().toISOString(),agentCount:results.length,evaluations:results,automaticPromotion:false,automaticPermissionChanges:false,note:"Only observed runs are evaluated; missing evidence is never treated as success."};
  }

  return {status,createTask,listTasks,getTask,dispatchReadOnly,evaluations};
}
