-- Applied only to the isolated Automation child branch batch-pdf-question-pipeline-staging.
CREATE TABLE IF NOT EXISTS agent_os.pdf_question_batches (
 batch_id uuid PRIMARY KEY DEFAULT gen_random_uuid(), batch_key text NOT NULL UNIQUE,
 status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','paused','completed','completed_with_review','failed','cancelled')),
 expected_documents smallint NOT NULL CHECK (expected_documents BETWEEN 1 AND 30),
 metadata jsonb NOT NULL DEFAULT '{}'::jsonb, created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(), completed_at timestamptz
);
CREATE TABLE IF NOT EXISTS agent_os.pdf_question_documents (
 document_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 batch_id uuid NOT NULL REFERENCES agent_os.pdf_question_batches(batch_id) ON DELETE CASCADE,
 source_provider text NOT NULL DEFAULT 'google_drive', source_file_id text NOT NULL,
 source_name text NOT NULL, source_sha256 char(64),
 page_count smallint NOT NULL CHECK (page_count BETWEEN 1 AND 50),
 status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','paused','completed','completed_with_review','failed')),
 metadata jsonb NOT NULL DEFAULT '{}'::jsonb, created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE(batch_id,source_provider,source_file_id)
);
CREATE TABLE IF NOT EXISTS agent_os.pdf_question_pages (
 page_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 document_id uuid NOT NULL REFERENCES agent_os.pdf_question_documents(document_id) ON DELETE CASCADE,
 page_number smallint NOT NULL CHECK (page_number BETWEEN 1 AND 50),
 source_image_ref jsonb NOT NULL DEFAULT '{}'::jsonb,
 extracted_question_count integer NOT NULL DEFAULT 0 CHECK (extracted_question_count >= 0),
 checkpoint jsonb NOT NULL DEFAULT '{}'::jsonb,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(document_id,page_number)
);
CREATE TABLE IF NOT EXISTS agent_os.pdf_question_phase_jobs (
 job_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 page_id uuid NOT NULL REFERENCES agent_os.pdf_question_pages(page_id) ON DELETE CASCADE,
 phase smallint NOT NULL CHECK (phase BETWEEN 1 AND 4),
 status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','retry_wait','completed','needs_review','failed','cancelled')),
 attempts smallint NOT NULL DEFAULT 0 CHECK (attempts >= 0),
 max_attempts smallint NOT NULL DEFAULT 4 CHECK (max_attempts BETWEEN 1 AND 10),
 lease_owner text, lease_until timestamptz, next_attempt_at timestamptz NOT NULL DEFAULT now(),
 input_checkpoint jsonb NOT NULL DEFAULT '{}'::jsonb, output_checkpoint jsonb NOT NULL DEFAULT '{}'::jsonb,
 last_error_code text, last_error_message text, created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE(page_id,phase)
);
CREATE TABLE IF NOT EXISTS agent_os.pdf_question_items (
 question_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 document_id uuid NOT NULL REFERENCES agent_os.pdf_question_documents(document_id) ON DELETE CASCADE,
 page_id uuid NOT NULL REFERENCES agent_os.pdf_question_pages(page_id) ON DELETE CASCADE,
 sequence_no integer NOT NULL CHECK (sequence_no > 0), question_label text,
 subquestion_path text[] NOT NULL DEFAULT '{}',
 question_kind text NOT NULL DEFAULT 'unknown' CHECK (question_kind IN ('typed','handwritten','mixed','unknown')),
 visual_content jsonb NOT NULL, source_region jsonb NOT NULL,
 teacher_annotation_excluded boolean NOT NULL DEFAULT false,
 annotation_review_status text NOT NULL DEFAULT 'pending' CHECK (annotation_review_status IN ('pending','checked_no_solution_scribbles','excluded_teacher_scribbles','ambiguous')),
 extraction_confidence numeric(5,4) CHECK (extraction_confidence BETWEEN 0 AND 1),
 audit_status text NOT NULL DEFAULT 'pending' CHECK (audit_status IN ('pending','verified','needs_review','missing_suspected')),
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(document_id,sequence_no)
);
CREATE TABLE IF NOT EXISTS agent_os.pdf_question_diagrams (
 diagram_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 question_id uuid REFERENCES agent_os.pdf_question_items(question_id) ON DELETE CASCADE,
 page_id uuid NOT NULL REFERENCES agent_os.pdf_question_pages(page_id) ON DELETE CASCADE,
 source_region jsonb NOT NULL,
 representation_type text NOT NULL DEFAULT 'svg' CHECK (representation_type IN ('svg','geogebra','matplotlib')),
 vector_content text NOT NULL, comparison_method text NOT NULL,
 fidelity_score numeric(5,4) CHECK (fidelity_score BETWEEN 0 AND 1),
 retry_count smallint NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
 verification_status text NOT NULL DEFAULT 'pending' CHECK (verification_status IN ('pending','passed','needs_review','failed')),
 comparison_evidence jsonb NOT NULL DEFAULT '{}'::jsonb,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS agent_os.pdf_question_artifacts (
 artifact_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 batch_id uuid NOT NULL REFERENCES agent_os.pdf_question_batches(batch_id) ON DELETE CASCADE,
 document_id uuid REFERENCES agent_os.pdf_question_documents(document_id) ON DELETE CASCADE,
 artifact_type text NOT NULL CHECK (artifact_type IN ('page_image','diagram_svg','final_pdf','qa_report')),
 storage_provider text NOT NULL DEFAULT 'google_drive', storage_file_id text, storage_uri text,
 sha256 char(64), metadata jsonb NOT NULL DEFAULT '{}'::jsonb, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS agent_os.pdf_question_delivery_receipts (
 receipt_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 batch_id uuid NOT NULL REFERENCES agent_os.pdf_question_batches(batch_id) ON DELETE CASCADE,
 artifact_id uuid NOT NULL REFERENCES agent_os.pdf_question_artifacts(artifact_id) ON DELETE CASCADE,
 channel text NOT NULL CHECK (channel IN ('private_telegram','drive')),
 destination_ref text NOT NULL, status text NOT NULL CHECK (status IN ('pending','sent','failed')),
 idempotency_key text NOT NULL UNIQUE, provider_message_id text, error_code text,
 created_at timestamptz NOT NULL DEFAULT now(), delivered_at timestamptz
);
CREATE TABLE IF NOT EXISTS agent_os.pdf_question_pipeline_events (
 event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 batch_id uuid REFERENCES agent_os.pdf_question_batches(batch_id) ON DELETE CASCADE,
 document_id uuid REFERENCES agent_os.pdf_question_documents(document_id) ON DELETE CASCADE,
 page_id uuid REFERENCES agent_os.pdf_question_pages(page_id) ON DELETE CASCADE,
 phase smallint CHECK (phase BETWEEN 0 AND 4), event_type text NOT NULL,
 details jsonb NOT NULL DEFAULT '{}'::jsonb, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pdf_batches_status_created ON agent_os.pdf_question_batches(status,created_at);
CREATE INDEX IF NOT EXISTS idx_pdf_docs_batch_status ON agent_os.pdf_question_documents(batch_id,status);
CREATE INDEX IF NOT EXISTS idx_pdf_phase_queue ON agent_os.pdf_question_phase_jobs(phase,status,next_attempt_at,lease_until);
CREATE INDEX IF NOT EXISTS idx_pdf_pages_document_number ON agent_os.pdf_question_pages(document_id,page_number);
CREATE INDEX IF NOT EXISTS idx_pdf_questions_sequence ON agent_os.pdf_question_items(document_id,sequence_no);
CREATE UNIQUE INDEX IF NOT EXISTS idx_pdf_diagrams_page_region_unique ON agent_os.pdf_question_diagrams(page_id,source_region);
CREATE UNIQUE INDEX IF NOT EXISTS idx_pdf_artifacts_document_type_sha_unique ON agent_os.pdf_question_artifacts(document_id,artifact_type,sha256);
CREATE INDEX IF NOT EXISTS idx_pdf_diagrams_verification ON agent_os.pdf_question_diagrams(verification_status,fidelity_score);
REVOKE DELETE,TRUNCATE ON agent_os.pdf_question_batches,agent_os.pdf_question_documents,agent_os.pdf_question_pages,agent_os.pdf_question_phase_jobs,agent_os.pdf_question_items,agent_os.pdf_question_diagrams,agent_os.pdf_question_artifacts,agent_os.pdf_question_delivery_receipts,agent_os.pdf_question_pipeline_events FROM jarvis_agent_os_app;
REVOKE UPDATE ON agent_os.pdf_question_pipeline_events FROM jarvis_agent_os_app;
GRANT SELECT,INSERT,UPDATE ON agent_os.pdf_question_batches,agent_os.pdf_question_documents,agent_os.pdf_question_pages,agent_os.pdf_question_phase_jobs,agent_os.pdf_question_items,agent_os.pdf_question_diagrams,agent_os.pdf_question_artifacts,agent_os.pdf_question_delivery_receipts TO jarvis_agent_os_app;
GRANT SELECT,INSERT ON agent_os.pdf_question_pipeline_events TO jarvis_agent_os_app;
INSERT INTO agent_os.schema_migrations(version,description,checksum,applied_by) VALUES ('0003_batch_pdf_question_pipeline','Durable 4-phase image-only PDF question extraction, diagram QA, artifact and private delivery queue',NULL,'neondb_owner') ON CONFLICT(version) DO NOTHING;
