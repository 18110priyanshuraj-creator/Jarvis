import crypto from "node:crypto";

const hash = (value) => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
const bounded = (value, min, max, fallback) => Number.isInteger(value) ? Math.max(min, Math.min(max, value)) : fallback;
const safeJson = (value) => {
  const visit = (input, depth = 0) => {
    if (depth > 5 || input == null) return null;
    if (typeof input === "string") return input.slice(0, 4000);
    if (typeof input === "number" || typeof input === "boolean") return input;
    if (Array.isArray(input)) return input.slice(0, 30).map((item) => visit(item, depth + 1));
    if (typeof input !== "object") return null;
    const out = {};
    for (const [key, item] of Object.entries(input).slice(0, 40)) {
      if (/password|secret|token|credential|authorization|cookie|api.?key/i.test(key)) continue;
      out[key] = visit(item, depth + 1);
    }
    return out;
  };
  return visit(value);
};

function requireSql(sql) {
  if (typeof sql !== "function") throw new TypeError("A configured Neon SQL tagged-template client is required.");
  return sql;
}

export function createNeonDeadLetterStore({ sql: sqlInput, now = () => new Date() } = {}) {
  const sql = requireSql(sqlInput);

  async function put(entry) {
    if (!entry || typeof entry.taskId !== "string" || !/^[0-9a-f-]{36}$/i.test(entry.taskId)) throw new TypeError("Dead-letter taskId must be a UUID.");
    const payload = safeJson({
      stepId: entry.stepId, specialist: entry.specialist, recoverable: entry.recoverable === true,
      recoveryAttempts: bounded(entry.recoveryAttempts, 0, 100, 0),
      lastRecoveryError: entry.lastRecoveryError || null
    });
    const reason = typeof entry.reason === "string" ? entry.reason : JSON.stringify(safeJson(entry.reason || { code: "SPECIALIST_FAILED" }));
    const rows = await sql`
      INSERT INTO agent_os.dead_letter_tasks(task_id, reason, original_payload, attempts, status, first_failed_at, last_failed_at)
      VALUES (${entry.taskId}::uuid, ${reason.slice(0, 2000)}, ${JSON.stringify(payload)}::jsonb, ${bounded(entry.attempts, 0, 100, 0)}, 'open', ${now().toISOString()}::timestamptz, ${now().toISOString()}::timestamptz)
      ON CONFLICT (task_id) DO UPDATE SET
        reason=EXCLUDED.reason,
        original_payload=EXCLUDED.original_payload,
        attempts=GREATEST(agent_os.dead_letter_tasks.attempts, EXCLUDED.attempts),
        status='open',
        last_failed_at=EXCLUDED.last_failed_at,
        resolved_at=NULL,
        resolution_notes=NULL
      RETURNING dead_letter_id, task_id
    `;
    return rows[0];
  }

  async function claim({ limit = 10, leaseSeconds = 300 } = {}) {
    const size = bounded(limit, 1, 50, 10);
    const lease = bounded(leaseSeconds, 1, 3600, 300);
    const rows = await sql`
      WITH picked AS (
        SELECT dead_letter_id FROM agent_os.dead_letter_tasks
        WHERE status='open' OR (status='requeued' AND last_failed_at < now() - (${lease} * INTERVAL '1 second'))
        ORDER BY last_failed_at ASC
        LIMIT ${size}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE agent_os.dead_letter_tasks AS d
      SET status='requeued',
          attempts=d.attempts+1,
          original_payload=jsonb_set(
            d.original_payload,
            '{recoveryAttempts}',
            to_jsonb(COALESCE((d.original_payload->>'recoveryAttempts')::integer,0)+1),
            true
          ),
          last_failed_at=${now().toISOString()}::timestamptz
      FROM picked
      WHERE d.dead_letter_id=picked.dead_letter_id
      RETURNING d.dead_letter_id, d.task_id, d.reason, d.original_payload, d.attempts, d.status
    `;
    return rows.map((row) => ({
      deadLetterId: row.dead_letter_id, taskId: row.task_id, reason: row.reason,
      stepId: row.original_payload?.stepId, specialist: row.original_payload?.specialist,
      recoverable: row.original_payload?.recoverable === true,
      attempts: row.attempts, recoveryAttempts: Number(row.original_payload?.recoveryAttempts || 0)
    }));
  }

  async function list({ limit = 10 } = {}) {
    const size = bounded(limit, 1, 50, 10);
    const rows = await sql`
      SELECT dead_letter_id, task_id, reason, original_payload, attempts, status
      FROM agent_os.dead_letter_tasks
      WHERE status IN ('open','requeued')
      ORDER BY last_failed_at ASC LIMIT ${size}
    `;
    return rows.map((row) => ({
      deadLetterId: row.dead_letter_id, taskId: row.task_id, reason: row.reason,
      stepId: row.original_payload?.stepId, specialist: row.original_payload?.specialist,
      recoverable: row.original_payload?.recoverable === true,
      attempts: row.attempts, recoveryAttempts: Number(row.original_payload?.recoveryAttempts || 0)
    }));
  }

  async function ignore(entry, reason = "Recovery attempt limit exhausted.") {
    const rows = await sql`
      UPDATE agent_os.dead_letter_tasks
      SET status='ignored', resolved_at=${now().toISOString()}::timestamptz,
          resolution_notes=${String(reason).slice(0, 500)}
      WHERE dead_letter_id=${entry.deadLetterId}::uuid AND status IN ('open','requeued')
      RETURNING dead_letter_id
    `;
    return rows.length === 1;
  }

  async function remove(entry) {
    const rows = await sql`
      UPDATE agent_os.dead_letter_tasks
      SET status='resolved', resolved_at=${now().toISOString()}::timestamptz,
          resolution_notes='Recovered by bounded specialist recovery adapter.'
      WHERE dead_letter_id=${entry.deadLetterId}::uuid AND status IN ('open','requeued')
      RETURNING dead_letter_id
    `;
    return rows.length === 1;
  }

  return Object.freeze({ put, claim, list, remove, ignore });
}

export function createNeonCanaryStateStore({ sql: sqlInput, now = () => new Date() } = {}) {
  const sql = requireSql(sqlInput);

  async function getState() {
    const rows = await sql`
      SELECT stable_version, active_version, traffic_percent, permission_fingerprint,
             candidate_version, canary_percent, canary_state, updated_at
      FROM agent_os.canary_release_state WHERE state_key='primary' LIMIT 1
    `;
    if (!rows.length) {
      const error = new Error("Canary state is not initialized with a verified release anchor.");
      error.code = "CANARY_STATE_UNINITIALIZED";
      throw error;
    }
    const row = rows[0];
    return {
      stableVersion: row.stable_version, activeVersion: row.active_version,
      trafficPercent: row.traffic_percent, permissionFingerprint: row.permission_fingerprint,
      candidateVersion: row.candidate_version, canaryPercent: row.canary_percent,
      canaryState: row.canary_state, updatedAt: row.updated_at
    };
  }

  async function seedInitialState({ stableVersion, activeVersion = stableVersion, permissionFingerprint } = {}) {
    if (!/^[a-zA-Z0-9._-]{1,80}$/.test(stableVersion || "") ||
        !/^[a-zA-Z0-9._-]{1,80}$/.test(activeVersion || "") ||
        typeof permissionFingerprint !== "string" || permissionFingerprint.length < 8) {
      throw new TypeError("Initial canary state requires verified release versions and permission fingerprint.");
    }
    const rows = await sql`
      INSERT INTO agent_os.canary_release_state
        (state_key, stable_version, active_version, traffic_percent, permission_fingerprint, canary_state, updated_at)
      VALUES ('primary', ${stableVersion}, ${activeVersion}, 100, ${permissionFingerprint}, 'stable', ${now().toISOString()}::timestamptz)
      ON CONFLICT (state_key) DO NOTHING
      RETURNING state_key
    `;
    return { initialized: rows.length === 1 };
  }

  async function saveLastKnownGood(value) {
    if (!value?.stableVersion || !value?.activeVersion ||
        typeof value.permissionFingerprint !== "string" || value.permissionFingerprint.length < 8) {
      throw new TypeError("Last-known-good anchor is incomplete.");
    }
    await sql`
      INSERT INTO agent_os.canary_release_state
        (state_key, stable_version, active_version, traffic_percent, permission_fingerprint, canary_version, canary_percent, canary_state, updated_at)
      VALUES ('primary', ${value.stableVersion}, ${value.activeVersion}, ${bounded(value.trafficPercent,1,100,100)},
        ${value.permissionFingerprint}, NULL, NULL, 'stable', ${now().toISOString()}::timestamptz)
      ON CONFLICT (state_key) DO UPDATE SET
        stable_version=EXCLUDED.stable_version, active_version=EXCLUDED.active_version,
        traffic_percent=EXCLUDED.traffic_percent, permission_fingerprint=EXCLUDED.permission_fingerprint,
        canary_version=NULL, canary_percent=NULL, canary_state='stable', updated_at=EXCLUDED.updated_at
    `;
  }

  async function getLastKnownGood() {
    const state = await getState();
    return {
      stableVersion: state.stableVersion, activeVersion: state.activeVersion,
      trafficPercent: state.trafficPercent, permissionFingerprint: state.permissionFingerprint,
      candidateVersion: state.candidateVersion, capturedAt: state.updatedAt
    };
  }

  async function setTraffic({ version, percent, mode = "canary" } = {}) {
    if (!/^[a-zA-Z0-9._-]{1,80}$/.test(version || "")) throw new TypeError("Release version is invalid.");
    const exposure = bounded(percent, 1, 100, 0);
    if (!exposure || (mode === "canary" && exposure > 10) || !["canary","rollback","stable"].includes(mode)) {
      throw new TypeError("Traffic change exceeds the Level 0-1 canary boundary.");
    }
    const rows = await sql`
      UPDATE agent_os.canary_release_state
      SET active_version=${version}, traffic_percent=${exposure},
          candidate_version=${mode === "canary" ? version : null},
          canary_percent=${mode === "canary" ? exposure : null},
          canary_state=${mode === "canary" ? "canary" : mode === "rollback" ? "rolled_back" : "stable"},
          updated_at=${now().toISOString()}::timestamptz
      WHERE state_key='primary'
      RETURNING state_key
    `;
    if (!rows.length) {
      const error = new Error("Canary state is not initialized; no traffic state was changed.");
      error.code = "CANARY_STATE_UNINITIALIZED";
      throw error;
    }
    return getState();
  }

  async function recordRollback({ candidateVersion = null, restoredVersion, reason, permissionFingerprint, permissionUnchanged }) {
    if (!restoredVersion || typeof permissionFingerprint !== "string" || permissionFingerprint.length < 8) {
      throw new TypeError("Rollback record is incomplete.");
    }
    await sql`
      INSERT INTO agent_os.canary_rollback_records(candidate_version, restored_version, reason, permission_fingerprint, permission_unchanged)
      VALUES (${candidateVersion}, ${restoredVersion}, ${String(reason || "ROLLBACK").slice(0,120)},
        ${permissionFingerprint}, ${permissionUnchanged === true})
    `;
  }

  async function listRollbackRecords({ limit = 20 } = {}) {
    return sql`
      SELECT rollback_id, candidate_version, restored_version, reason, permission_fingerprint,
             permission_unchanged, created_at
      FROM agent_os.canary_rollback_records ORDER BY created_at DESC LIMIT ${bounded(limit,1,100,20)}
    `;
  }

  return Object.freeze({ getState, seedInitialState, saveLastKnownGood, getLastKnownGood, setTraffic, recordRollback, listRollbackRecords });
}

export function createNeonSpecialistIdempotencyStore({ sql: sqlInput, now = () => new Date() } = {}) {
  const sql = requireSql(sqlInput);
  return Object.freeze({
    async begin({ specialist, idempotencyKey, taskId, request }) {
      const rows = await sql`
        INSERT INTO agent_os.tool_execution_logs
          (task_id, tool_name, operation, idempotency_key, status, request_redacted, started_at)
        VALUES (${taskId}::uuid, ${specialist}, 'specialist.execute', ${idempotencyKey},
          'STARTED', ${JSON.stringify(safeJson(request || {}))}::jsonb, ${now().toISOString()}::timestamptz)
        ON CONFLICT (tool_name, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
        RETURNING tool_execution_id
      `;
      if (rows.length) return { claimed: true };
      const prior = await sql`
        SELECT status, response_redacted, error_code FROM agent_os.tool_execution_logs
        WHERE tool_name=${specialist} AND idempotency_key=${idempotencyKey} LIMIT 1
      `;
      if (prior[0]?.status === "SUCCEEDED") return { claimed: false, cached: prior[0].response_redacted };
      const error = new Error("A prior specialist execution is unresolved; replay is blocked to preserve at-most-once behavior.");
      error.code = "IDEMPOTENCY_REPLAY_BLOCKED";
      throw error;
    },
    async complete({ specialist, idempotencyKey, result }) {
      const rows = await sql`
        UPDATE agent_os.tool_execution_logs
        SET status='SUCCEEDED', response_redacted=${JSON.stringify(safeJson(result))}::jsonb,
            completed_at=${now().toISOString()}::timestamptz
        WHERE tool_name=${specialist} AND idempotency_key=${idempotencyKey} AND status='STARTED'
        RETURNING tool_execution_id
      `;
      if (!rows.length) throw new Error("Specialist idempotency completion did not own a STARTED record.");
    },
    async fail({ specialist, idempotencyKey, error }) {
      await sql`
        UPDATE agent_os.tool_execution_logs
        SET status='FAILED', error_code=${String(error?.code || "SPECIALIST_FAILED").slice(0,50)},
            error_message='Specialist execution failed; replay requires explicit reconciliation.',
            completed_at=${now().toISOString()}::timestamptz
        WHERE tool_name=${specialist} AND idempotency_key=${idempotencyKey} AND status='STARTED'
      `;
    }
  });
}

export const specialistIdempotencyKey = ({ taskId, stepId, specialist, input }) =>
  hash({ taskId, stepId, specialist, input: safeJson(input || {}) });
