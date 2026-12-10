import crypto from "node:crypto";
import { validateBatchInput } from "./validation.js";

function requireSql(value) {
  if (typeof value !== "function" || typeof value.transaction !== "function") {
    throw new TypeError("A Neon tagged-template SQL client with transaction() is required.");
  }
  return value;
}

export function createBatchPdfQueue({ sql: sqlInput } = {}) {
  const sql = requireSql(sqlInput);

  async function registerBatch(input) {
    const batch = validateBatchInput(input);
    const manifestHash = crypto.createHash("sha256").update(JSON.stringify(batch.documents)).digest("hex");
    const existing = await sql`SELECT batch_id, expected_documents, metadata->>'manifestHash' AS manifest_hash
      FROM agent_os.pdf_question_batches WHERE batch_key=${batch.batchKey}`;
    if (existing[0]) {
      if (existing[0].manifest_hash !== manifestHash || Number(existing[0].expected_documents) !== batch.documents.length) {
        throw Object.assign(new Error("Batch key already exists with a different manifest."), { code: "BATCH_IDEMPOTENCY_CONFLICT" });
      }
      return { batchId: existing[0].batch_id, duplicate: true };
    }
    const statements = [sql`
      INSERT INTO agent_os.pdf_question_batches(batch_key, expected_documents, metadata)
      VALUES (${batch.batchKey}, ${batch.documents.length}, ${JSON.stringify({ ...batch.metadata, totalPages: batch.totalPages, manifestHash })}::jsonb)
      ON CONFLICT (batch_key) DO UPDATE SET updated_at=now()
      WHERE agent_os.pdf_question_batches.metadata->>'manifestHash' = EXCLUDED.metadata->>'manifestHash'
      RETURNING batch_id
    `];
    for (const doc of batch.documents) {
      statements.push(sql`
        INSERT INTO agent_os.pdf_question_documents(batch_id, source_file_id, source_name, source_sha256, page_count)
        SELECT batch_id, ${doc.fileId}, ${doc.name}, ${doc.sha256}, ${doc.pageCount}
        FROM agent_os.pdf_question_batches WHERE batch_key = ${batch.batchKey} AND metadata->>'manifestHash' = ${manifestHash}
        ON CONFLICT (batch_id, source_provider, source_file_id) DO NOTHING RETURNING document_id
      `);
      statements.push(sql`
        INSERT INTO agent_os.pdf_question_pages(document_id, page_number)
        SELECT document_id, n::smallint
        FROM agent_os.pdf_question_documents
        CROSS JOIN LATERAL generate_series(1, ${doc.pageCount}) AS n
        WHERE batch_id = (SELECT batch_id FROM agent_os.pdf_question_batches WHERE batch_key = ${batch.batchKey} AND metadata->>'manifestHash' = ${manifestHash})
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
          WHERE batch_id = (SELECT batch_id FROM agent_os.pdf_question_batches WHERE batch_key = ${batch.batchKey} AND metadata->>'manifestHash' = ${manifestHash})
            AND source_file_id = ${doc.fileId}
        )
        ON CONFLICT (page_id, phase) DO NOTHING
      `);
    }
    const results = await sql.transaction(statements);
    const inserted = results?.[0]?.[0]?.batch_id;
    if (!inserted) throw Object.assign(new Error("Batch registration lost an idempotency race."), { code: "BATCH_IDEMPOTENCY_CONFLICT" });
    return { batchId: inserted, duplicate: false, documentCount: batch.documents.length, pageCount: batch.totalPages };
  }

  async function claimNext({ phase, workerId, leaseSeconds = 300 } = {}) {
    if (!Number.isInteger(phase) || phase < 1 || phase > 4) throw new TypeError("phase must be 1-4.");
    if (typeof workerId !== "string" || workerId.length < 3 || workerId.length > 120) throw new TypeError("workerId is invalid.");
    const lease = Number.isInteger(leaseSeconds) ? Math.max(30, Math.min(1800, leaseSeconds)) : 300;
    await sql`
      UPDATE agent_os.pdf_question_phase_jobs
      SET status='failed',lease_owner=NULL,lease_until=NULL,
          last_error_code='LEASE_EXPIRED_MAX_ATTEMPTS',
          last_error_message='Worker lease expired after the maximum attempt count.',updated_at=now()
      WHERE phase=${phase} AND status='running' AND lease_until < now() AND attempts >= max_attempts
    `;
    const rows = await sql`
      WITH candidate AS (
        SELECT j.job_id
        FROM agent_os.pdf_question_phase_jobs j
        WHERE j.phase = ${phase}
          AND (
            j.phase <> 1 OR EXISTS (
              SELECT 1 FROM agent_os.pdf_question_pages p
              WHERE p.page_id=j.page_id AND (
                p.page_number=1 OR EXISTS (
                  SELECT 1 FROM agent_os.pdf_question_pages pp
                  JOIN agent_os.pdf_question_phase_jobs pj ON pj.page_id=pp.page_id AND pj.phase=1 AND pj.status='completed'
                  WHERE pp.document_id=p.document_id AND pp.page_number=p.page_number-1
                )
              )
            )
          )
          AND (
            j.phase <> 2 OR EXISTS (
              SELECT 1 FROM agent_os.pdf_question_pages p
              JOIN agent_os.pdf_question_documents d ON d.document_id=p.document_id
              WHERE p.page_id=j.page_id AND (
                p.page_number=d.page_count OR EXISTS (
                  SELECT 1 FROM agent_os.pdf_question_pages pn
                  JOIN agent_os.pdf_question_phase_jobs jn ON jn.page_id=pn.page_id AND jn.phase=1 AND jn.status='completed'
                  WHERE pn.document_id=p.document_id AND pn.page_number=p.page_number+1
                )
              )
            )
          )
          AND (j.phase = 1 OR EXISTS (SELECT 1 FROM agent_os.pdf_question_phase_jobs prev WHERE prev.page_id=j.page_id AND prev.phase=j.phase-1 AND prev.status='completed'))
          AND j.attempts < j.max_attempts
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

  async function completeJob({ jobId, workerId, output, status = "completed" }) {
    if (!["completed", "needs_review"].includes(status)) throw new TypeError("Invalid completion status.");
    const safeOutput = JSON.stringify(output ?? {});
    const result = await sql.transaction([
      sql`UPDATE agent_os.pdf_question_phase_jobs
          SET status=${status}, output_checkpoint=${safeOutput}::jsonb,
              lease_owner=NULL, lease_until=NULL, updated_at=now()
          WHERE job_id=${jobId}::uuid AND status='running' AND lease_owner=${workerId}
            AND lease_until > now() RETURNING page_id, phase`,
      sql`UPDATE agent_os.pdf_question_pages p
          SET checkpoint=jsonb_set(p.checkpoint, ARRAY['phase' || j.phase::text], ${safeOutput}::jsonb, true),
              updated_at=now()
          FROM agent_os.pdf_question_phase_jobs j
          WHERE j.job_id=${jobId}::uuid AND j.page_id=p.page_id AND j.status=${status}
            AND j.lease_owner IS NULL`
    ]);
    const completed = result?.[0]?.[0];
    if (!completed) throw Object.assign(new Error("Job lease was lost before completion."), { code: "JOB_LEASE_LOST" });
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

  async function persistExtractedQuestions({ job, questions }) {
    const context = await getPageContext(job.page_id);
    if (!context) throw new Error("Page context no longer exists.");
    const statements = [sql`UPDATE agent_os.pdf_question_items SET audit_status='missing_suspected', updated_at=now() WHERE page_id=${job.page_id}::uuid`];
    for (const question of questions) {
      statements.push(sql`
        INSERT INTO agent_os.pdf_question_items(
          document_id,page_id,sequence_no,question_label,subquestion_path,question_kind,
          visual_content,source_region,teacher_annotation_excluded,annotation_review_status,extraction_confidence
        ) VALUES (
          ${context.document_id}::uuid,${job.page_id}::uuid,${question.sequenceNo},
          ${question.questionLabel || null},${question.subquestionPath || []},${question.questionKind},
          ${JSON.stringify(question.visualContent)}::jsonb,${JSON.stringify(question.sourceRegion)}::jsonb,
          ${question.teacherAnnotationExcluded},${question.annotationReviewStatus},
          ${Number.isFinite(question.confidence) ? question.confidence : null}
        )
        ON CONFLICT(document_id,sequence_no) DO UPDATE SET
          page_id=EXCLUDED.page_id,question_label=EXCLUDED.question_label,
          subquestion_path=EXCLUDED.subquestion_path,question_kind=EXCLUDED.question_kind,
          visual_content=EXCLUDED.visual_content,source_region=EXCLUDED.source_region,
          teacher_annotation_excluded=EXCLUDED.teacher_annotation_excluded,
          annotation_review_status=EXCLUDED.annotation_review_status,
          extraction_confidence=EXCLUDED.extraction_confidence,audit_status='pending',updated_at=now()
      `);
    }
    statements.push(sql`UPDATE agent_os.pdf_question_pages SET extracted_question_count=${questions.length},updated_at=now() WHERE page_id=${job.page_id}::uuid`);
    await sql.transaction(statements);
    return { persisted: questions.length };
  }

  async function persistDiagrams({ job, diagrams }) {
    const context = await getPageContext(job.page_id);
    if (!context) throw new Error("Page context no longer exists.");
    const statements = [];
    for (const diagram of diagrams) {
      statements.push(sql`
        INSERT INTO agent_os.pdf_question_diagrams(
          question_id,page_id,source_region,representation_type,vector_content,
          comparison_method,fidelity_score,retry_count,verification_status,comparison_evidence
        )
        VALUES (
          (SELECT question_id FROM agent_os.pdf_question_items WHERE document_id=${context.document_id}::uuid AND sequence_no=${diagram.questionSequenceNo}),
          ${job.page_id}::uuid,${JSON.stringify(diagram.sourceRegion)}::jsonb,
          ${diagram.representationType},${diagram.svg},'registered_visual_similarity',
          ${diagram.fidelityScore},${diagram.attempts},${diagram.verificationStatus},
          ${JSON.stringify(diagram.comparisonEvidence)}::jsonb
        )
        ON CONFLICT(page_id,source_region) DO UPDATE SET
          vector_content=EXCLUDED.vector_content,representation_type=EXCLUDED.representation_type,
          fidelity_score=EXCLUDED.fidelity_score,retry_count=EXCLUDED.retry_count,
          verification_status=EXCLUDED.verification_status,
          comparison_evidence=EXCLUDED.comparison_evidence,updated_at=now()
      `);
    }
    if (statements.length) await sql.transaction(statements);
    return { persisted: statements.length };
  }

  async function recordAudit({ job, output }) {
    const missing = Array.isArray(output?.missingQuestionSequences) ? output.missingQuestionSequences : [];
    const review = Array.isArray(output?.needsReviewSequences) ? output.needsReviewSequences : [];
    await sql`
      UPDATE agent_os.pdf_question_items
      SET audit_status=CASE
        WHEN sequence_no = ANY(${missing}::integer[]) THEN 'missing_suspected'
        WHEN sequence_no = ANY(${review}::integer[]) THEN 'needs_review'
        ELSE 'verified' END,
        updated_at=now()
      WHERE page_id=${job.page_id}::uuid
    `;
    return { verified: true };
  }

  async function getSequenceContext({ documentId, pageNumber }) {
    const rows = await sql`
      SELECT p.page_number, COALESCE(jsonb_agg(jsonb_build_object(
        'sequenceNo',q.sequence_no,'questionLabel',q.question_label,'subquestionPath',q.subquestion_path,
        'auditStatus',q.audit_status,'annotationReviewStatus',q.annotation_review_status
      ) ORDER BY q.sequence_no) FILTER (WHERE q.question_id IS NOT NULL),'[]'::jsonb) AS questions
      FROM agent_os.pdf_question_pages p
      LEFT JOIN agent_os.pdf_question_items q ON q.page_id=p.page_id
      WHERE p.document_id=${documentId}::uuid AND p.page_number BETWEEN ${Math.max(1,pageNumber-1)} AND ${pageNumber+1}
      GROUP BY p.page_number ORDER BY p.page_number
    `;
    return {
      previousPage: rows.find((x) => Number(x.page_number) === pageNumber - 1) || null,
      currentPage: rows.find((x) => Number(x.page_number) === pageNumber) || null,
      nextPage: rows.find((x) => Number(x.page_number) === pageNumber + 1) || null,
      questions: rows.find((x) => Number(x.page_number) === pageNumber)?.questions || []
    };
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

  async function assertDocumentReady(documentId) {
    const rows = await sql`
      SELECT d.page_count,
        COUNT(*) FILTER (WHERE j.phase=4 AND j.status='completed') AS phase4_complete,
        COUNT(*) FILTER (WHERE j.phase IN (2,3) AND j.status='needs_review') AS blocked_review,
        COUNT(*) FILTER (WHERE j.phase IN (2,3) AND j.status <> 'completed') AS incomplete_audits,
        (SELECT COUNT(*) FROM agent_os.pdf_question_items q WHERE q.document_id=d.document_id AND q.audit_status <> 'verified') AS unverified_questions,
        (SELECT COUNT(*) FROM agent_os.pdf_question_diagrams g JOIN agent_os.pdf_question_pages p2 ON p2.page_id=g.page_id
          WHERE p2.document_id=d.document_id AND g.verification_status <> 'passed') AS unverified_diagrams
      FROM agent_os.pdf_question_documents d
      JOIN agent_os.pdf_question_pages p ON p.document_id=d.document_id
      JOIN agent_os.pdf_question_phase_jobs j ON j.page_id=p.page_id
      WHERE d.document_id=${documentId}::uuid
      GROUP BY d.document_id,d.page_count
    `;
    const row = rows[0];
    if (!row || Number(row.phase4_complete) !== Number(row.page_count) ||
        Number(row.blocked_review) > 0 || Number(row.incomplete_audits) > 0 ||
        Number(row.unverified_questions) > 0 || Number(row.unverified_diagrams) > 0) {
      throw Object.assign(new Error("Document is not eligible for final PDF assembly or delivery."), { code: "DOCUMENT_NOT_READY", details: row || null });
    }
    return row;
  }

  async function recordArtifact({ documentId, fileId, sha256, metadata = {} }) {
    if (typeof fileId !== "string" || !fileId || !/^[a-f0-9]{64}$/i.test(sha256 || "")) throw new TypeError("Private artifact ID and SHA-256 are required.");
    const rows = await sql`
      INSERT INTO agent_os.pdf_question_artifacts(batch_id,document_id,artifact_type,storage_file_id,sha256,metadata)
      SELECT batch_id,document_id,'final_pdf',${fileId},${sha256},${JSON.stringify(metadata)}::jsonb
      FROM agent_os.pdf_question_documents WHERE document_id=${documentId}::uuid
      ON CONFLICT(document_id,artifact_type,sha256) DO UPDATE SET storage_file_id=EXCLUDED.storage_file_id,metadata=EXCLUDED.metadata
      RETURNING artifact_id,batch_id
    `;
    if (!rows[0]) throw new Error("Document not found while recording final PDF artifact.");
    return rows[0];
  }

  async function getDeliveryReceipt(idempotencyKey) {
    const rows = await sql`SELECT * FROM agent_os.pdf_question_delivery_receipts WHERE idempotency_key=${idempotencyKey}`;
    return rows[0] || null;
  }

  async function recordDelivery({ batchId, artifactId, channel, destinationRef, status, idempotencyKey, providerMessageId = null, errorCode = null }) {
    if (!["private_telegram","drive"].includes(channel) || !["pending","sent","failed"].includes(status)) throw new TypeError("Invalid delivery receipt.");
    const rows = await sql`
      INSERT INTO agent_os.pdf_question_delivery_receipts(
        batch_id,artifact_id,channel,destination_ref,status,idempotency_key,provider_message_id,error_code,delivered_at
      ) VALUES (
        ${batchId}::uuid,${artifactId}::uuid,${channel},${destinationRef},${status},${idempotencyKey},
        ${providerMessageId},${errorCode},CASE WHEN ${status}='sent' THEN now() ELSE NULL END
      )
      ON CONFLICT(idempotency_key) DO UPDATE SET
        status=EXCLUDED.status,provider_message_id=COALESCE(EXCLUDED.provider_message_id,agent_os.pdf_question_delivery_receipts.provider_message_id),
        error_code=EXCLUDED.error_code,delivered_at=EXCLUDED.delivered_at
      WHERE agent_os.pdf_question_delivery_receipts.artifact_id=EXCLUDED.artifact_id
        AND agent_os.pdf_question_delivery_receipts.channel=EXCLUDED.channel
        AND agent_os.pdf_question_delivery_receipts.destination_ref=EXCLUDED.destination_ref
      RETURNING receipt_id,status,provider_message_id
    `;
    if (!rows[0]) throw Object.assign(new Error("Delivery idempotency key conflicts with a different destination or artifact."), { code: "DELIVERY_IDEMPOTENCY_CONFLICT" });
    return rows[0];
  }



  async function renewLease({ jobId, workerId, leaseSeconds = 300 }) {
    const lease = Number.isInteger(leaseSeconds) ? Math.max(30, Math.min(1800, leaseSeconds)) : 300;
    const rows = await sql`
      UPDATE agent_os.pdf_question_phase_jobs
      SET lease_until=now() + (${lease} * interval '1 second'), updated_at=now()
      WHERE job_id=${jobId}::uuid AND status='running' AND lease_owner=${workerId}
        AND lease_until > now()
      RETURNING job_id,lease_until
    `;
    if (!rows[0]) throw Object.assign(new Error("Job lease could not be renewed; ownership was lost."), { code: "JOB_LEASE_LOST" });
    return rows[0];
  }

  async function claimNextFinalization({ workerId, leaseSeconds = 900 } = {}) {
    if (typeof workerId !== "string" || workerId.length < 3 || workerId.length > 120) throw new TypeError("workerId is invalid.");
    const lease = Number.isInteger(leaseSeconds) ? Math.max(60, Math.min(1800, leaseSeconds)) : 900;
    await sql`
      UPDATE agent_os.pdf_question_documents
      SET status='failed',updated_at=now(),metadata=metadata || jsonb_build_object('finalizationError',jsonb_build_object('code','LEASE_EXPIRED_MAX_ATTEMPTS','message','Finalization lease expired after four claims.'))
      WHERE status='running' AND updated_at < now() - (${lease} * interval '1 second')
        AND COALESCE((metadata->>'finalizationAttempts')::integer,0) >= 4
    `;
    const rows = await sql`
      WITH candidate AS (
        SELECT d.document_id
        FROM agent_os.pdf_question_documents d
        WHERE (d.status='queued' OR (d.status='running' AND d.updated_at < now() - (${lease} * interval '1 second')))
          AND COALESCE((d.metadata->>'finalizationAttempts')::integer,0) < 4
          AND (SELECT COUNT(*) FROM agent_os.pdf_question_pages p
            JOIN agent_os.pdf_question_phase_jobs j ON j.page_id=p.page_id AND j.phase=4 AND j.status='completed'
            WHERE p.document_id=d.document_id) = d.page_count
          AND NOT EXISTS (SELECT 1 FROM agent_os.pdf_question_pages p
            JOIN agent_os.pdf_question_phase_jobs j ON j.page_id=p.page_id
            WHERE p.document_id=d.document_id AND j.phase IN (2,3) AND j.status <> 'completed')
          AND NOT EXISTS (SELECT 1 FROM agent_os.pdf_question_items q
            WHERE q.document_id=d.document_id AND q.audit_status <> 'verified')
          AND NOT EXISTS (SELECT 1 FROM agent_os.pdf_question_diagrams g
            JOIN agent_os.pdf_question_pages p ON p.page_id=g.page_id
            WHERE p.document_id=d.document_id AND g.verification_status <> 'passed')
        ORDER BY d.updated_at,d.document_id
        FOR UPDATE SKIP LOCKED LIMIT 1
      )
      UPDATE agent_os.pdf_question_documents d
      SET status='running',updated_at=now(),
          metadata=jsonb_set(jsonb_set(d.metadata,'{finalizationAttempts}',
            to_jsonb(COALESCE((d.metadata->>'finalizationAttempts')::integer,0)+1),true),'{finalizationWorkerId}',to_jsonb(${workerId}::text),true)
      FROM candidate c WHERE d.document_id=c.document_id
      RETURNING d.document_id
    `;
    return rows[0] || null;
  }

  async function renewFinalizationLease({ documentId, workerId }) {
    const rows = await sql`UPDATE agent_os.pdf_question_documents SET updated_at=now()
      WHERE document_id=${documentId}::uuid AND status='running'
        AND metadata->>'finalizationWorkerId'=${workerId} RETURNING document_id`;
    if (!rows[0]) throw Object.assign(new Error("Finalization lease could not be renewed."), { code: "FINALIZATION_LEASE_LOST" });
    return rows[0];
  }

  async function completeFinalization({ documentId, workerId }) {
    const rows = await sql`
      UPDATE agent_os.pdf_question_documents
      SET status='completed',updated_at=now()
      WHERE document_id=${documentId}::uuid AND status='running' AND metadata->>'finalizationWorkerId'=${workerId}
      RETURNING batch_id
    `;
    if (!rows[0]) throw Object.assign(new Error("Finalization lease was lost before completion."), { code: "FINALIZATION_LEASE_LOST" });
    await sql`
      UPDATE agent_os.pdf_question_batches b SET
        status=CASE WHEN NOT EXISTS (
          SELECT 1 FROM agent_os.pdf_question_documents d
          WHERE d.batch_id=b.batch_id AND d.status <> 'completed'
        ) THEN 'completed' ELSE b.status END,
        completed_at=CASE WHEN NOT EXISTS (
          SELECT 1 FROM agent_os.pdf_question_documents d
          WHERE d.batch_id=b.batch_id AND d.status <> 'completed'
        ) THEN now() ELSE b.completed_at END,
        updated_at=now()
      WHERE b.batch_id=${rows[0].batch_id}::uuid
    `;
    return { completed: true };
  }

  async function releaseFinalization({ documentId, workerId, error }) {
    const rows = await sql`
      UPDATE agent_os.pdf_question_documents
      SET status=CASE WHEN COALESCE((metadata->>'finalizationAttempts')::integer,0) >= 4 THEN 'failed' ELSE 'queued' END,
          metadata=metadata || jsonb_build_object('finalizationError',jsonb_build_object(
            'code',${String(error?.code || "FINALIZATION_FAILED").slice(0,100)},
            'message',${String(error?.message || "Finalization failed").slice(0,500)}
          )),
          updated_at=now()
      WHERE document_id=${documentId}::uuid AND status='running' AND metadata->>'finalizationWorkerId'=${workerId}
      RETURNING status
    `;
    if (!rows[0]) throw Object.assign(new Error("Finalization lease was lost before release."), { code: "FINALIZATION_LEASE_LOST" });
    return rows[0];
  }

  async function recoverDeadLetter({ jobId }) {
    const rows = await sql`
      UPDATE agent_os.pdf_question_phase_jobs
      SET status='retry_wait',attempts=0,next_attempt_at=now(),
          lease_owner=NULL,lease_until=NULL,last_error_code=NULL,last_error_message=NULL,updated_at=now()
      WHERE job_id=${jobId}::uuid AND status='failed'
      RETURNING job_id,page_id,phase
    `;
    if (!rows[0]) throw Object.assign(new Error("Dead-letter job was not found or is not failed."), { code: "DEAD_LETTER_NOT_FOUND" });
    return rows[0];
  }


  async function recoverFinalizationDeadLetter({ documentId }) {
    const rows = await sql`
      UPDATE agent_os.pdf_question_documents
      SET status='queued',updated_at=now(),
          metadata=(metadata - 'finalizationError' - 'finalizationWorkerId' - 'finalizationAttempts')
      WHERE document_id=${documentId}::uuid AND status='failed'
      RETURNING document_id
    `;
    if (!rows[0]) throw Object.assign(new Error("Finalization dead-letter document was not found or is not failed."), { code: "FINALIZATION_DEAD_LETTER_NOT_FOUND" });
    return rows[0];
  }

  async function getBatchStatus(batchId) {
    const batches = await sql`SELECT batch_id,batch_key,status,expected_documents,metadata,created_at,updated_at FROM agent_os.pdf_question_batches WHERE batch_id=${batchId}::uuid`;
    if (!batches[0]) return null;
    const documents = await sql`SELECT d.document_id,d.source_name,d.page_count,d.status,
      COUNT(*) FILTER (WHERE j.status='completed') AS completed_jobs,
      COUNT(*) FILTER (WHERE j.status='needs_review') AS review_jobs,
      COUNT(*) FILTER (WHERE j.status='failed') AS failed_jobs,COUNT(*) AS total_jobs
      FROM agent_os.pdf_question_documents d
      LEFT JOIN agent_os.pdf_question_pages p ON p.document_id=d.document_id
      LEFT JOIN agent_os.pdf_question_phase_jobs j ON j.page_id=p.page_id
      WHERE d.batch_id=${batchId}::uuid GROUP BY d.document_id ORDER BY d.created_at,d.document_id`;
    return { batch: batches[0], documents };
  }

  async function getDocumentAssemblyData(documentId) {
    const docs = await sql`SELECT document_id,page_count,source_file_id,source_name FROM agent_os.pdf_question_documents WHERE document_id=${documentId}::uuid`;
    if (!docs[0]) throw new Error("Document not found.");
    const questions = await sql`SELECT sequence_no AS "sequenceNo",question_label AS "questionLabel",subquestion_path AS "subquestionPath",question_kind AS "questionKind",visual_content AS "visualContent",source_region AS "sourceRegion",annotation_review_status AS "annotationReviewStatus",extraction_confidence AS confidence FROM agent_os.pdf_question_items WHERE document_id=${documentId}::uuid ORDER BY sequence_no`;
    const diagrams = await sql`SELECT q.sequence_no AS "questionSequenceNo",g.source_region AS "sourceRegion",g.representation_type AS "representationType",g.vector_content AS svg,g.fidelity_score AS "fidelityScore",g.verification_status AS "verificationStatus" FROM agent_os.pdf_question_diagrams g JOIN agent_os.pdf_question_items q ON q.question_id=g.question_id WHERE q.document_id=${documentId}::uuid ORDER BY q.sequence_no`;
    return { document: docs[0], questions, diagrams };
  }

  return Object.freeze({ registerBatch, claimNext, renewLease, completeJob, failJob, recoverDeadLetter, claimNextFinalization, renewFinalizationLease, completeFinalization, releaseFinalization, recoverFinalizationDeadLetter, getPageContext, persistExtractedQuestions, persistDiagrams, recordAudit, getSequenceContext, getBatchStatus, getDocumentAssemblyData, assertDocumentReady, recordArtifact, getDeliveryReceipt, recordDelivery });
}
