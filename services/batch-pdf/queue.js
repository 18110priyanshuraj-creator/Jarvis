import { validateBatchInput } from "./validation.js";

function requireSql(value) {
  if (typeof value !== "function" || typeof value.transaction !== "function") {
    throw new TypeError("A Neon tagged-template SQL client with transaction() is required.");
  }
  return value;
}

export function createBatchPdfQueue({ sql: sqlInput, now = () => new Date() } = {}) {
  const sql = requireSql(sqlInput);

  async function registerBatch(input) {
    const batch = validateBatchInput(input);
    const statements = [sql`
      INSERT INTO agent_os.pdf_question_batches(batch_key, expected_documents, metadata)
      VALUES (${batch.batchKey}, ${batch.documents.length}, ${JSON.stringify({ ...batch.metadata, totalPages: batch.totalPages })}::jsonb)
      ON CONFLICT (batch_key) DO NOTHING RETURNING batch_id
    `];
    for (const doc of batch.documents) {
      statements.push(sql`
        INSERT INTO agent_os.pdf_question_documents(batch_id, source_file_id, source_name, source_sha256, page_count)
        SELECT batch_id, ${doc.fileId}, ${doc.name}, ${doc.sha256}, ${doc.pageCount}
        FROM agent_os.pdf_question_batches WHERE batch_key = ${batch.batchKey}
        ON CONFLICT (batch_id, source_provider, source_file_id) DO NOTHING RETURNING document_id
      `);
      statements.push(sql`
        INSERT INTO agent_os.pdf_question_pages(document_id, page_number)
        SELECT document_id, n::smallint
        FROM agent_os.pdf_question_documents
        CROSS JOIN LATERAL generate_series(1, ${doc.pageCount}) AS n
        WHERE batch_id = (SELECT batch_id FROM agent_os.pdf_question_batches WHERE batch_key = ${batch.batchKey})
          AND source_file_id = ${doc.fileId}
        ON CONFLICT (document_id, page_number) DO NOTHING
      `);
      statements.push(sql`
        INSERT INTO agent_os.pdf_question_phase_jobs(page_id, phase, max_attempts)
        SELECT page_id, phase, 4
        FROM agent_os.pdf_question_pages
        CROSS JOIN LATERAL unnest(ARRAY[1,2,3,4]::smallint[]) AS phase
        WHERE document_id = (
          SELECT document_id FROM agent_os.pdf_question_documents
          WHERE batch_id = (SELECT batch_id FROM agent_os.pdf_question_batches WHERE batch_key = ${batch.batchKey})
            AND source_file_id = ${doc.fileId}
        )
        ON CONFLICT (page_id, phase) DO NOTHING
      `);
    }
    const results = await sql.transaction(statements);
    const inserted = results?.[0]?.[0]?.batch_id;
    if (!inserted) {
      const existing = await sql`SELECT batch_id, expected_documents FROM agent_os.pdf_question_batches WHERE batch_key = ${batch.batchKey}`;
      if (!existing.length || Number(existing[0].expected_documents) !== batch.documents.length) {
        throw Object.assign(new Error("Batch key already exists with conflicting metadata."), { code: "BATCH_IDEMPOTENCY_CONFLICT" });
      }
      return { batchId: existing[0].batch_id, duplicate: true };
    }
    return { batchId: inserted, duplicate: false, documentCount: batch.documents.length, pageCount: batch.totalPages };
  }

  async function claimNext({ phase, workerId, leaseSeconds = 300 } = {}) {
    if (!Number.isInteger(phase) || phase < 1 || phase > 4) throw new TypeError("phase must be 1-4.");
    if (typeof workerId !== "string" || workerId.length < 3 || workerId.length > 120) throw new TypeError("workerId is invalid.");
    const lease = Number.isInteger(leaseSeconds) ? Math.max(30, Math.min(1800, leaseSeconds)) : 300;
    const rows = await sql`
      WITH candidate AS (
        SELECT j.job_id
        FROM agent_os.pdf_question_phase_jobs j
        WHERE j.phase = ${phase}
          AND ((j.status IN ('queued','retry_wait') AND j.next_attempt_at <= now())
            OR (j.status = 'running' AND j.lease_until < now()))
        ORDER BY j.created_at, j.job_id
        FOR UPDATE SKIP LOCKED LIMIT 1
      )
      UPDATE agent_os.pdf_question_phase_jobs j
      SET status='running', attempts=j.attempts+1, lease_owner=${workerId},
          lease_until=now() + (${lease} * interval '1 second'), updated_at=now()
      FROM candidate c
      WHERE j.job_id=c.job_id
      RETURNING j.job_id, j.page_id, j.phase, j.attempts, j.max_attempts,
        (SELECT row_to_json(p) FROM agent_os.pdf_question_pages p WHERE p.page_id=j.page_id) AS page,
        (SELECT row_to_json(d) FROM agent_os.pdf_question_documents d
          JOIN agent_os.pdf_question_pages p ON p.document_id=d.document_id WHERE p.page_id=j.page_id) AS document
    `;
    return rows[0] || null;
  }

  async function completeJob({ jobId, workerId, output }) {
    const safeOutput = JSON.stringify(output ?? {});
    const result = await sql.transaction([
      sql`UPDATE agent_os.pdf_question_phase_jobs
          SET status='completed', output_checkpoint=${safeOutput}::jsonb,
              lease_owner=NULL, lease_until=NULL, updated_at=now()
          WHERE job_id=${jobId}::uuid AND status='running' AND lease_owner=${workerId}
            AND lease_until > now() RETURNING page_id, phase`,
    ]);
    const completed = result?.[0]?.[0];
    if (!completed) throw Object.assign(new Error("Job lease was lost before completion."), { code: "JOB_LEASE_LOST" });
    await sql`
      UPDATE agent_os.pdf_question_pages
      SET checkpoint=jsonb_set(checkpoint, ARRAY[${"phase" + completed.phase}], ${safeOutput}::jsonb, true),
          updated_at=now()
      WHERE page_id=${completed.page_id}::uuid
    `;
    return { completed: true, pageId: completed.page_id, phase: completed.phase };
  }

  async function failJob({ jobId, workerId, error, retryDelaySeconds = 30 }) {
    const delay = Number.isInteger(retryDelaySeconds) ? Math.max(5, Math.min(3600, retryDelaySeconds)) : 30;
    const rows = await sql`
      UPDATE agent_os.pdf_question_phase_jobs
      SET status=CASE WHEN attempts < max_attempts THEN 'retry_wait' ELSE 'failed' END,
          next_attempt_at=now() + (${delay} * interval '1 second'),
          lease_owner=NULL, lease_until=NULL,
          last_error_code=${String(error?.code || "PHASE_FAILED").slice(0,100)},
          last_error_message=${String(error?.message || "Phase failed").slice(0,1000)},
          updated_at=now()
      WHERE job_id=${jobId}::uuid AND status='running' AND lease_owner=${workerId}
      RETURNING status, attempts, max_attempts
    `;
    if (!rows[0]) throw Object.assign(new Error("Job lease was lost before failure checkpoint."), { code: "JOB_LEASE_LOST" });
    return rows[0];
  }

  async function getPageContext(pageId) {
    const rows = await sql`
      SELECT p.page_id,p.page_number,p.checkpoint,d.document_id,d.batch_id,d.source_file_id,d.source_name,d.page_count
      FROM agent_os.pdf_question_pages p
      JOIN agent_os.pdf_question_documents d ON d.document_id=p.document_id
      WHERE p.page_id=${pageId}::uuid
    `;
    return rows[0] || null;
  }

  return Object.freeze({ registerBatch, claimNext, completeJob, failJob, getPageContext });
}
