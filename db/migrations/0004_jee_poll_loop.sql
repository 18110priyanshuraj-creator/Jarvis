-- 0004: Daily JEE quiz-poll syllabus loop and 24-hour cleanup.
-- Apply only to the isolated poll-loop staging branch until staging verification is complete.

ALTER TABLE jee_automation.polls
  ADD COLUMN IF NOT EXISTS channel_chat_id text,
  ADD COLUMN IF NOT EXISTS published_at timestamptz,
  ADD COLUMN IF NOT EXISTS delete_at timestamptz,
  ADD COLUMN IF NOT EXISTS delete_claimed_at timestamptz,
  ADD COLUMN IF NOT EXISTS deleted_at timestamptz,
  ADD COLUMN IF NOT EXISTS delete_status text NOT NULL DEFAULT 'not_scheduled',
  ADD COLUMN IF NOT EXISTS delete_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_delete_error text,
  ADD COLUMN IF NOT EXISTS schedule_run_key text,
  ADD COLUMN IF NOT EXISTS question_fingerprint char(64);

DO $$ BEGIN
  ALTER TABLE jee_automation.polls ADD CONSTRAINT polls_delete_status_check
    CHECK (delete_status IN ('not_scheduled','pending','deleting','deleted','retry','failed'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS polls_due_delete_idx
  ON jee_automation.polls(delete_status, delete_at)
  WHERE delete_status IN ('pending','retry');
CREATE UNIQUE INDEX IF NOT EXISTS polls_schedule_run_key_unique
  ON jee_automation.polls(schedule_run_key)
  WHERE schedule_run_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS polls_question_fingerprint_unique
  ON jee_automation.polls(question_fingerprint)
  WHERE question_fingerprint IS NOT NULL;

CREATE TABLE IF NOT EXISTS jee_automation.poll_syllabi (
  id bigserial PRIMARY KEY,
  owner_user_id text NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  is_active boolean NOT NULL DEFAULT true,
  source_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(owner_user_id, version)
);

CREATE TABLE IF NOT EXISTS jee_automation.poll_syllabus_topics (
  id bigserial PRIMARY KEY,
  syllabus_id bigint NOT NULL REFERENCES jee_automation.poll_syllabi(id) ON DELETE CASCADE,
  subject text NOT NULL CHECK (subject IN ('Physics','Chemistry','Maths')),
  position integer NOT NULL CHECK (position >= 0),
  topic text NOT NULL CHECK (length(trim(topic)) BETWEEN 1 AND 160),
  normalized_topic text GENERATED ALWAYS AS (lower(regexp_replace(trim(topic), '\\s+', ' ', 'g'))) STORED,
  times_served integer NOT NULL DEFAULT 0 CHECK (times_served >= 0),
  last_served_at timestamptz,
  is_active boolean NOT NULL DEFAULT true,
  UNIQUE(syllabus_id, subject, position),
  UNIQUE(syllabus_id, subject, normalized_topic)
);

CREATE TABLE IF NOT EXISTS jee_automation.poll_loop_state (
  owner_user_id text PRIMARY KEY,
  syllabus_id bigint NOT NULL REFERENCES jee_automation.poll_syllabi(id),
  physics_cursor integer NOT NULL DEFAULT 0 CHECK (physics_cursor >= 0),
  chemistry_cursor integer NOT NULL DEFAULT 0 CHECK (chemistry_cursor >= 0),
  maths_cursor integer NOT NULL DEFAULT 0 CHECK (maths_cursor >= 0),
  loop_sequence bigint NOT NULL DEFAULT 0 CHECK (loop_sequence >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS jee_automation.poll_schedule_runs (
  id bigserial PRIMARY KEY,
  schedule_key text NOT NULL UNIQUE,
  scheduled_for timestamptz NOT NULL,
  timezone text NOT NULL DEFAULT 'Asia/Kolkata',
  status text NOT NULL DEFAULT 'claimed'
    CHECK (status IN ('claimed','generating','published','partial','failed','skipped')),
  selected_subjects text[] NOT NULL,
  topic_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  poll_ids bigint[] NOT NULL DEFAULT '{}',
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  error text
);

CREATE TABLE IF NOT EXISTS jee_automation.poll_publication_jobs (
  id bigserial PRIMARY KEY,
  schedule_run_id bigint NOT NULL REFERENCES jee_automation.poll_schedule_runs(id),
  subject text NOT NULL CHECK (subject IN ('Physics','Chemistry','Maths')),
  topic text NOT NULL,
  idempotency_key text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'queued',
  poll_id bigint REFERENCES jee_automation.polls(id),
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT poll_publication_jobs_status_check
    CHECK (status IN ('queued','generating','sending','uncertain','ready','published','failed','cancelled'))
);
ALTER TABLE jee_automation.poll_publication_jobs DROP CONSTRAINT IF EXISTS poll_publication_jobs_status_check;
ALTER TABLE jee_automation.poll_publication_jobs ADD CONSTRAINT poll_publication_jobs_status_check
  CHECK (status IN ('queued','generating','sending','uncertain','ready','published','failed','cancelled'));
CREATE INDEX IF NOT EXISTS poll_publication_jobs_due_idx
  ON jee_automation.poll_publication_jobs(status, created_at);

CREATE OR REPLACE FUNCTION jee_automation.set_poll_syllabus_from_text(p_owner_user_id text,p_command text)
RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE
  v_body text;
  v_syllabus_id bigint;
  v_subject text;
  v_list text;
  v_topic text;
  v_pos integer;
  v_seen text[] := ARRAY[]::text[];
  v_match text[];
BEGIN
  IF p_owner_user_id IS NULL OR p_owner_user_id='' THEN RAISE EXCEPTION 'owner id is required'; END IF;
  IF length(p_command)>5000 THEN RAISE EXCEPTION 'syllabus command is too long'; END IF;
  v_body := regexp_replace(p_command,'^/poll[[:space:]]+syllabus[[:space:]]+','','i');
  FOR v_match IN SELECT regexp_matches(v_body,'(^|[|])[[:space:]]*(Physics|Chemistry|Maths)[[:space:]]*:[[:space:]]*([^|]+)','gi')
  LOOP
    v_subject := initcap(lower(v_match[2]));
    v_list := trim(v_match[3]);
    IF v_subject=ANY(v_seen) THEN RAISE EXCEPTION 'subject % was supplied more than once',v_subject; END IF;
    v_seen := array_append(v_seen,v_subject);
    IF v_list='' THEN RAISE EXCEPTION 'topic list for % is empty',v_subject; END IF;
  END LOOP;
  IF NOT ('Physics'=ANY(v_seen) AND 'Chemistry'=ANY(v_seen) AND 'Maths'=ANY(v_seen)) THEN
    RAISE EXCEPTION 'include all three subjects: Physics: ... | Chemistry: ... | Maths: ...';
  END IF;
  UPDATE jee_automation.poll_syllabi SET is_active=false,updated_at=now()
   WHERE owner_user_id=p_owner_user_id AND is_active=true;
  INSERT INTO jee_automation.poll_syllabi(owner_user_id,version,source_message)
  SELECT p_owner_user_id,COALESCE(MAX(version),0)+1,p_command
    FROM jee_automation.poll_syllabi WHERE owner_user_id=p_owner_user_id
  RETURNING id INTO v_syllabus_id;
  FOR v_match IN SELECT regexp_matches(v_body,'(^|[|])[[:space:]]*(Physics|Chemistry|Maths)[[:space:]]*:[[:space:]]*([^|]+)','gi')
  LOOP
    v_subject := initcap(lower(v_match[2]));
    v_list := v_match[3];
    v_pos := 0;
    FOREACH v_topic IN ARRAY regexp_split_to_array(v_list,'[;,]')
    LOOP
      v_topic := trim(v_topic);
      IF v_topic<>'' THEN
        INSERT INTO jee_automation.poll_syllabus_topics(syllabus_id,subject,position,topic)
        VALUES(v_syllabus_id,v_subject,v_pos,v_topic);
        v_pos := v_pos+1;
      END IF;
    END LOOP;
    IF v_pos=0 THEN RAISE EXCEPTION 'no valid topics found for %',v_subject; END IF;
  END LOOP;
  INSERT INTO jee_automation.poll_loop_state(owner_user_id,syllabus_id)
  VALUES(p_owner_user_id,v_syllabus_id)
  ON CONFLICT(owner_user_id) DO UPDATE SET syllabus_id=EXCLUDED.syllabus_id,
    physics_cursor=0,chemistry_cursor=0,maths_cursor=0,loop_sequence=0,updated_at=now();
  RETURN v_syllabus_id;
END;
$$;

CREATE OR REPLACE FUNCTION jee_automation.claim_daily_poll_run(p_owner_user_id text,p_scheduled_for timestamptz)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  v_subjects text[];
  v_run_id bigint;
  v_key text;
  v_syllabus_id bigint;
  v_subject text;
  v_cursor integer;
  v_count integer;
  v_topic text;
  v_snapshot jsonb := '{}'::jsonb;
  v_existing jsonb;
BEGIN
  IF p_owner_user_id IS NULL OR p_owner_user_id='' OR p_scheduled_for IS NULL THEN
    RAISE EXCEPTION 'owner and scheduled timestamp are required';
  END IF;
  v_subjects := CASE EXTRACT(ISODOW FROM p_scheduled_for AT TIME ZONE 'Asia/Kolkata')::integer
    WHEN 1 THEN ARRAY['Physics','Maths']
    WHEN 2 THEN ARRAY['Chemistry','Physics']
    WHEN 3 THEN ARRAY['Maths','Chemistry']
    WHEN 4 THEN ARRAY['Physics','Maths']
    WHEN 5 THEN ARRAY['Chemistry','Physics']
    WHEN 6 THEN ARRAY['Maths','Chemistry']
    WHEN 7 THEN ARRAY['Physics','Maths']
  END;
  v_key := 'jee-poll-loop:'||to_char(p_scheduled_for AT TIME ZONE 'Asia/Kolkata','YYYY-MM-DD');
  SELECT syllabus_id INTO v_syllabus_id FROM jee_automation.poll_loop_state
   WHERE owner_user_id=p_owner_user_id FOR UPDATE;
  IF v_syllabus_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM jee_automation.poll_syllabi WHERE id=v_syllabus_id
      AND owner_user_id=p_owner_user_id AND is_active=true
  ) THEN RAISE EXCEPTION 'no active syllabus is configured for owner'; END IF;
  INSERT INTO jee_automation.poll_schedule_runs(schedule_key,scheduled_for,timezone,status,selected_subjects)
  VALUES(v_key,p_scheduled_for,'Asia/Kolkata','claimed',v_subjects)
  ON CONFLICT(schedule_key) DO NOTHING RETURNING id INTO v_run_id;
  IF v_run_id IS NULL THEN
    SELECT jsonb_build_object('run_id',id,'schedule_key',schedule_key,'status',status,
      'selected_subjects',selected_subjects,'topic_snapshot',topic_snapshot,
      'poll_ids',poll_ids,'idempotent_replay',true)
      INTO v_existing FROM jee_automation.poll_schedule_runs WHERE schedule_key=v_key;
    RETURN v_existing;
  END IF;
  FOREACH v_subject IN ARRAY v_subjects LOOP
    SELECT count(*) INTO v_count FROM jee_automation.poll_syllabus_topics
     WHERE syllabus_id=v_syllabus_id AND subject=v_subject AND is_active=true;
    IF v_count=0 THEN RAISE EXCEPTION 'no active topics configured for %',v_subject; END IF;
    CASE v_subject
      WHEN 'Physics' THEN SELECT physics_cursor INTO v_cursor FROM jee_automation.poll_loop_state WHERE owner_user_id=p_owner_user_id;
      WHEN 'Chemistry' THEN SELECT chemistry_cursor INTO v_cursor FROM jee_automation.poll_loop_state WHERE owner_user_id=p_owner_user_id;
      ELSE SELECT maths_cursor INTO v_cursor FROM jee_automation.poll_loop_state WHERE owner_user_id=p_owner_user_id;
    END CASE;
    SELECT topic INTO v_topic FROM jee_automation.poll_syllabus_topics
     WHERE syllabus_id=v_syllabus_id AND subject=v_subject AND is_active=true
     ORDER BY position OFFSET (v_cursor%v_count) LIMIT 1;
    UPDATE jee_automation.poll_syllabus_topics SET times_served=times_served+1,last_served_at=p_scheduled_for
     WHERE id=(SELECT id FROM jee_automation.poll_syllabus_topics
       WHERE syllabus_id=v_syllabus_id AND subject=v_subject AND is_active=true
       ORDER BY position OFFSET (v_cursor%v_count) LIMIT 1);
    UPDATE jee_automation.poll_loop_state SET
      physics_cursor=CASE WHEN v_subject='Physics' THEN physics_cursor+1 ELSE physics_cursor END,
      chemistry_cursor=CASE WHEN v_subject='Chemistry' THEN chemistry_cursor+1 ELSE chemistry_cursor END,
      maths_cursor=CASE WHEN v_subject='Maths' THEN maths_cursor+1 ELSE maths_cursor END,
      loop_sequence=loop_sequence+1,updated_at=now()
     WHERE owner_user_id=p_owner_user_id;
    v_snapshot := v_snapshot||jsonb_build_object(v_subject,v_topic);
  END LOOP;
  UPDATE jee_automation.poll_schedule_runs SET topic_snapshot=v_snapshot,status='generating' WHERE id=v_run_id;
  RETURN jsonb_build_object('run_id',v_run_id,'schedule_key',v_key,'status','generating',
    'selected_subjects',v_subjects,'topic_snapshot',v_snapshot,'idempotent_replay',false);
END;
$$;

CREATE OR REPLACE FUNCTION jee_automation.claim_due_poll_deletions(p_limit integer DEFAULT 50)
RETURNS TABLE(poll_id bigint,channel_chat_id text,telegram_message_id bigint,delete_at timestamptz,attempt integer)
LANGUAGE sql AS $$
  WITH due AS (
    SELECT p.id FROM jee_automation.polls p
     WHERE (p.delete_status IN ('pending','retry') OR (p.delete_status='deleting' AND (p.delete_claimed_at IS NULL OR p.delete_claimed_at<now()-interval '10 minutes')))
       AND p.delete_at<=now() AND p.channel_chat_id IS NOT NULL AND p.telegram_message_id IS NOT NULL
     ORDER BY p.delete_at,p.id FOR UPDATE SKIP LOCKED
     LIMIT LEAST(GREATEST(COALESCE(p_limit,50),1),100)
  ), claimed AS (
    UPDATE jee_automation.polls p SET delete_status='deleting',delete_claimed_at=now(),
      delete_attempts=p.delete_attempts+1,last_delete_error=NULL
    FROM due WHERE p.id=due.id
    RETURNING p.id,p.channel_chat_id,p.telegram_message_id,p.delete_at,p.delete_attempts
  )
  SELECT id,channel_chat_id,telegram_message_id,delete_at,delete_attempts FROM claimed;
$$;

CREATE OR REPLACE FUNCTION jee_automation.finish_poll_deletion(p_poll_id bigint,p_success boolean,p_error text DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
  UPDATE jee_automation.polls SET delete_status=CASE WHEN p_success THEN 'deleted' ELSE 'retry' END,
    deleted_at=CASE WHEN p_success THEN now() ELSE deleted_at END,
    delete_claimed_at=NULL,
    last_delete_error=CASE WHEN p_success THEN NULL ELSE left(COALESCE(p_error,'Telegram delete failed'),1000) END,
    status=CASE WHEN p_success THEN 'closed' ELSE status END
  WHERE id=p_poll_id AND delete_status='deleting';
  RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION jee_automation.mark_poll_published(
  p_poll_id bigint,p_channel_chat_id text,p_telegram_message_id bigint,
  p_telegram_poll_id text,p_published_at timestamptz DEFAULT now()
) RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
  IF p_channel_chat_id IS NULL OR p_telegram_message_id IS NULL OR p_telegram_poll_id IS NULL THEN
    RAISE EXCEPTION 'Telegram channel, message and poll ids are required';
  END IF;
  UPDATE jee_automation.polls SET channel_chat_id=p_channel_chat_id,
    telegram_chat_id=p_channel_chat_id,telegram_message_id=p_telegram_message_id,
    telegram_poll_id=p_telegram_poll_id,published_at=p_published_at,
    closes_at=p_published_at+interval '24 hours',
    delete_at=p_published_at+interval '24 hours',delete_status='pending',status='open'
  WHERE id=p_poll_id AND status IN ('draft','pending_review','open')
    AND (published_at IS NULL OR published_at=p_published_at);
  RETURN FOUND;
END;
$$;

GRANT SELECT,INSERT,UPDATE ON jee_automation.poll_syllabi,
  jee_automation.poll_syllabus_topics,jee_automation.poll_loop_state,
  jee_automation.poll_schedule_runs,jee_automation.poll_publication_jobs TO jarvis_agent_os_app;
GRANT SELECT,INSERT,UPDATE ON jee_automation.polls TO jarvis_agent_os_app;
GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA jee_automation TO jarvis_agent_os_app;
GRANT EXECUTE ON FUNCTION jee_automation.set_poll_syllabus_from_text(text,text),
  jee_automation.claim_daily_poll_run(text,timestamptz),
  jee_automation.claim_due_poll_deletions(integer),
  jee_automation.finish_poll_deletion(bigint,boolean,text),
  jee_automation.mark_poll_published(bigint,text,bigint,text,timestamptz) TO jarvis_agent_os_app;
