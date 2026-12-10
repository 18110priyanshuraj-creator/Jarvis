import { neon } from "@neondatabase/serverless";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { createHash } from "node:crypto";

const SUBJECTS = ["Physics", "Chemistry", "Maths"];
const MAX_DELETE_BATCH = 50;

export function fingerprintQuestion(question) {
  const normalized = String(question).normalize("NFKC").toLocaleLowerCase("en").replace(/\s+/g, " ").trim();
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

export function validateQuizPoll(value) {
  if (!value || typeof value !== "object") throw new Error("Gemini returned no poll object");
  const { question, options, correct_option_id, explanation, answer_key } = value;
  if (typeof question !== "string" || !question.trim() || question.length > 300) throw new Error("Invalid poll question");
  if (!Array.isArray(options) || options.length < 2 || options.length > 4) throw new Error("Poll needs 2–4 options");
  const texts = options.map((item) => item?.text);
  if (texts.some((item) => typeof item !== "string" || !item.trim() || item.length > 100)) throw new Error("Invalid option text");
  if (new Set(texts.map((item) => item.trim().toLowerCase())).size !== texts.length) throw new Error("Duplicate poll options");
  if (!Number.isInteger(correct_option_id) || correct_option_id < 0 || correct_option_id >= options.length) throw new Error("Invalid correct_option_id");
  if (typeof explanation !== "string" || explanation.length > 200) throw new Error("Invalid public explanation");
  if (typeof answer_key !== "string" || !answer_key.trim() || /NEEDS_CHECK/i.test(answer_key)) throw new Error("Unverified private answer key");
  return { question: question.trim(), options: texts.map((text) => ({ text: text.trim() })), correct_option_id, explanation: explanation.trim(), answer_key: answer_key.trim() };
}

async function telegram(method, payload, { token, fetchImpl }) {
  const response = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.ok !== true) {
    const error = new Error(data.description || `Telegram ${method} failed with HTTP ${response.status}`);
    error.telegramDescription = data.description || "";
    error.httpStatus = response.status;
    throw error;
  }
  return data.result;
}

function alreadyDeleted(error) {
  return /message to delete not found|message_id_invalid|message not found/i.test(error?.telegramDescription || error?.message || "");
}

async function generatePoll({ topic, subject, apiKey, model, fetchImpl, avoidQuestions = [] }) {
  const avoidBlock = avoidQuestions.length
    ? "\nPreviously used question stems — do not repeat or lightly paraphrase them:\n" + avoidQuestions.slice(0, 40).map((question, index) => (index + 1) + ". " + question).join("\n")
    : "";
  const prompt = "Create exactly one accurate JEE-level multiple-choice quiz poll for subject " + subject + ", topic " + topic + ". Return JSON only with keys question, options (2-4 objects with text), correct_option_id (zero-based integer), explanation (<=200 characters), answer_key (private derivation). Independently solve and verify; exactly one option must be correct. If uncertain return answer_key beginning NEEDS_CHECK. Use plain text, no LaTeX. Keep question <=300 characters and each option <=100 characters. The question must be genuinely distinct from every prior stem listed below; change the underlying setup, not merely the wording." + avoidBlock;
  const url = "https://generativelanguage.googleapis.com/v1beta/models/" + encodeURIComponent(model) + ":generateContent?key=" + encodeURIComponent(apiKey);
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: "application/json", temperature: 0.1, maxOutputTokens: 1400 }
    })
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error?.message || "Gemini request failed with HTTP " + response.status);
  const raw = payload.candidates?.[0]?.content?.parts?.map((part) => part.text || "").join("").trim();
  if (!raw) throw new Error("Gemini returned empty content");
  return validateQuizPoll(JSON.parse(raw));
}

function required(env, key) {
  const value = env[key];
  if (!value || !String(value).trim()) throw new Error(`Missing required environment variable: ${key}`);
  return String(value).trim();
}

export async function runDailyPollLoop({
  env = process.env,
  fetchImpl = fetch,
  now = new Date(),
  clock = () => new Date(),
  sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms)),
  logger = console,
  sqlClient
} = {}) {
  if (!env.DATABASE_URL) throw new Error("DATABASE_URL is required");
  const db = sqlClient || neon(env.DATABASE_URL);
  const token = required(env, "TELEGRAM_BOT_TOKEN");
  const cleanupEnabled = env.JEE_POLL_CLEANUP_ENABLED !== "false";
  const autoPublishEnabled = env.JEE_POLL_AUTOPUBLISH_ENABLED === "true";
  const results = { deleted: 0, deleteRetries: 0, published: 0, skipped: false };

  // Expired messages are cleaned independently of the publishing toggle.
  if (cleanupEnabled) {
    // The scheduler can start a few seconds before the prior day's exact delete_at.
    // Wait briefly for near-due rows rather than deleting early or missing the 24-hour edge.
    const nearDue = await db.query(
      "SELECT MIN(delete_at) AS next_due_at FROM jee_automation.polls WHERE delete_status IN ('pending','retry') AND delete_at > now() AND delete_at <= now() + interval '90 seconds'"
    );
    const nextDueAt = nearDue[0]?.next_due_at ? new Date(nearDue[0].next_due_at).getTime() : 0;
    const waitMs = nextDueAt - clock().getTime();
    if (waitMs > 0 && waitMs <= 90000) await sleep(waitMs);
    const due = await db.query(
      "SELECT * FROM jee_automation.claim_due_poll_deletions($1)",
      [MAX_DELETE_BATCH]
    );
    for (const poll of due) {
      try {
        await telegram("deleteMessage", {
          chat_id: poll.channel_chat_id,
          message_id: Number(poll.telegram_message_id)
        }, { token, fetchImpl });
        await db.query("SELECT jee_automation.finish_poll_deletion($1, true, NULL)", [poll.poll_id]);
        results.deleted += 1;
      } catch (error) {
        if (alreadyDeleted(error)) {
          await db.query("SELECT jee_automation.finish_poll_deletion($1, true, NULL)", [poll.poll_id]);
          results.deleted += 1;
        } else {
          await db.query("SELECT jee_automation.finish_poll_deletion($1, false, $2)", [poll.poll_id, error.message]);
          if (Number(poll.attempt) >= 5) {
            await db.query("UPDATE jee_automation.polls SET delete_status='failed' WHERE id=$1 AND delete_status='retry'", [poll.poll_id]);
          }
          results.deleteRetries += 1;
          logger.error?.("Poll deletion failed", { pollId: poll.poll_id, error: error.message });
        }
      }
    }
  }

  if (!autoPublishEnabled) {
    results.skipped = "JEE_POLL_AUTOPUBLISH_ENABLED is not true; public poll publishing remains disabled";
    return results;
  }

  const ownerId = required(env, "POLL_OWNER_TELEGRAM_ID");
  const ownerChatId = required(env, "TELEGRAM_OWNER_CHAT_ID");
  const channelId = required(env, "TELEGRAM_CHANNEL_CHAT_ID");
  const apiKey = required(env, "GEMINI_API_KEY");
  const model = env.GEMINI_POLL_MODEL || "gemini-3.5-flash";
  const claimed = await db.query(
    "SELECT jee_automation.claim_daily_poll_run($1, $2::timestamptz) AS run",
    [ownerId, now.toISOString()]
  );
  const run = claimed[0]?.run;
  if (!run) throw new Error("Could not claim daily poll run");
  if (["published", "skipped"].includes(run.status)) {
    results.skipped = `Schedule already processed with status ${run.status}`;
    return results;
  }

  for (const subject of run.selected_subjects || []) {
    const topic = run.topic_snapshot?.[subject];
    if (!topic) throw new Error(`No topic selected for ${subject}`);
    const idempotencyKey = `${run.schedule_key}:${subject}`;
    await db.query(
      `INSERT INTO jee_automation.poll_publication_jobs(schedule_run_id,subject,topic,idempotency_key,status)
       VALUES($1,$2,$3,$4,'queued') ON CONFLICT(idempotency_key) DO NOTHING`,
      [run.run_id, subject, topic, idempotencyKey]
    );
    const jobRows = await db.query(
      "SELECT * FROM jee_automation.poll_publication_jobs WHERE idempotency_key=$1",
      [idempotencyKey]
    );
    const job = jobRows[0];
    if (!job || job.status === "published" || job.status === "uncertain") continue;
    if (job.status === "sending") {
      const inFlight = await db.query(
        "SELECT id,status FROM jee_automation.polls WHERE schedule_run_key=$1",
        [idempotencyKey]
      );
      if (inFlight[0]?.status === "open") {
        await db.query("UPDATE jee_automation.poll_publication_jobs SET status='published',poll_id=$2,updated_at=now() WHERE id=$1", [job.id, inFlight[0].id]);
      } else {
        await db.query("UPDATE jee_automation.poll_publication_jobs SET status='uncertain',last_error='Previous worker stopped during Telegram send; reconcile before retry',updated_at=now() WHERE id=$1", [job.id]);
      }
      continue;
    }
    if (job.status === "failed" || job.status === "cancelled") continue;

    await db.query(
      "UPDATE jee_automation.poll_publication_jobs SET status='generating', attempts=attempts+1, updated_at=now() WHERE id=$1 AND status IN ('queued','generating')",
      [job.id]
    );
    const topicLabel = `${subject}: ${topic}`;
    const existingPollRows = await db.query(
      "SELECT id,question,options,answer_key,correct_option_id,explanation,status FROM jee_automation.polls WHERE schedule_run_key=$1",
      [idempotencyKey]
    );
    let pollId = existingPollRows[0]?.id;
    let poll = existingPollRows[0] ? {
      question: existingPollRows[0].question,
      options: existingPollRows[0].options,
      answer_key: existingPollRows[0].answer_key,
      correct_option_id: existingPollRows[0].correct_option_id,
      explanation: existingPollRows[0].explanation
    } : null;
    if (["open", "closed"].includes(existingPollRows[0]?.status)) {
      await db.query("UPDATE jee_automation.poll_publication_jobs SET status='published',poll_id=$2,updated_at=now() WHERE id=$1", [job.id, pollId]);
      continue;
    }
    if (!pollId) {
      const priorRows = await db.query(
        "SELECT question FROM jee_automation.polls WHERE question_fingerprint IS NOT NULL ORDER BY created_at DESC LIMIT 40"
      );
      const avoidQuestions = priorRows.map((row) => row.question);
      for (let attempt = 0; attempt < 4 && !pollId; attempt += 1) {
        const candidate = await generatePoll({ topic, subject, apiKey, model, fetchImpl, avoidQuestions });
        const fingerprint = fingerprintQuestion(candidate.question);
        const duplicates = await db.query(
          "SELECT id FROM jee_automation.polls WHERE question_fingerprint=$1 LIMIT 1",
          [fingerprint]
        );
        if (duplicates.length) {
          avoidQuestions.unshift(candidate.question);
          continue;
        }
        const inserted = await db.query(
          `INSERT INTO jee_automation.polls(topic,question,options,status,answer_key,correct_option_id,explanation,schedule_run_key,question_fingerprint)
           VALUES($1,$2,$3::jsonb,'draft',$4,$5,$6,$7,$8)
           ON CONFLICT DO NOTHING
           RETURNING id`,
          [topicLabel, candidate.question, JSON.stringify(candidate.options), candidate.answer_key, candidate.correct_option_id, candidate.explanation, idempotencyKey, fingerprint]
        );
        if (inserted[0]?.id) {
          pollId = inserted[0].id;
          poll = candidate;
          break;
        }
        const replay = await db.query(
          "SELECT id,question,options,answer_key,correct_option_id,explanation,status FROM jee_automation.polls WHERE schedule_run_key=$1",
          [idempotencyKey]
        );
        if (replay[0]) {
          pollId = replay[0].id;
          poll = {
            question: replay[0].question, options: replay[0].options,
            answer_key: replay[0].answer_key, correct_option_id: replay[0].correct_option_id,
            explanation: replay[0].explanation
          };
          break;
        }
        avoidQuestions.unshift(candidate.question);
      }
      if (!pollId || !poll) {
        await db.query("UPDATE jee_automation.poll_publication_jobs SET status='failed',last_error='Could not generate a non-duplicate question after four attempts',updated_at=now() WHERE id=$1", [job.id]);
        logger.error?.("Daily poll skipped because generated questions duplicated prior content", { subject, topic });
        continue;
      }
    }
    await db.query("UPDATE jee_automation.poll_publication_jobs SET poll_id=$2,status='sending',updated_at=now() WHERE id=$1", [job.id, pollId]);

    const publishedAt = new Date(Math.floor(clock().getTime() / 1000) * 1000);
    const closeDate = Math.floor(publishedAt.getTime() / 1000) + 86400;
    let sent;
    try {
      sent = await telegram("sendPoll", {
        chat_id: channelId,
        question: poll.question,
        options: poll.options,
        type: "quiz",
        correct_option_id: poll.correct_option_id,
        explanation: poll.explanation,
        is_anonymous: true,
        allows_multiple_answers: false,
        close_date: closeDate
      }, { token, fetchImpl });
    } catch (error) {
      // A network timeout may occur after Telegram accepted the poll. Never resend automatically.
      await db.query("UPDATE jee_automation.poll_publication_jobs SET status='uncertain',last_error=$2,updated_at=now() WHERE id=$1", [job.id, error.message]);
      await db.query("UPDATE jee_automation.poll_schedule_runs SET status='partial',error=$2 WHERE id=$1", [run.run_id, error.message]);
      throw error;
    }

    const telegramPollId = sent.poll?.id;
    if (!telegramPollId || !sent.message_id) {
      await db.query("UPDATE jee_automation.poll_publication_jobs SET status='uncertain',last_error='Telegram response omitted message or poll id',updated_at=now() WHERE id=$1", [job.id]);
      throw new Error("Telegram accepted sendPoll but returned incomplete identifiers; reconcile manually");
    }
    const finalize = await db.query(
      "SELECT jee_automation.mark_poll_published($1,$2,$3,$4,$5::timestamptz) AS ok",
      [pollId, channelId, sent.message_id, String(telegramPollId), publishedAt.toISOString()]
    );
    if (finalize[0]?.ok !== true) {
      await db.query("UPDATE jee_automation.poll_publication_jobs SET status='uncertain',last_error='Telegram sent poll but Neon finalization did not confirm',updated_at=now() WHERE id=$1", [job.id]);
      throw new Error("Poll sent but Neon finalization failed; automatic retry blocked");
    }
    await db.query("UPDATE jee_automation.poll_publication_jobs SET status='published',updated_at=now() WHERE id=$1", [job.id]);
    await telegram("sendMessage", {
      chat_id: ownerChatId,
      text: `🔐 Private answer key — ${subject}: ${topic}\n\n${poll.question}\n\n${poll.answer_key}\n\nPublic poll: ${sent.message_id}\nCloses and is scheduled for deletion at: ${new Date(closeDate * 1000).toISOString()}`
    }, { token, fetchImpl });
    results.published += 1;
  }

  const states = await db.query(
    "SELECT status FROM jee_automation.poll_publication_jobs WHERE schedule_run_id=$1",
    [run.run_id]
  );
  const allPublished = states.length === 2 && states.every((item) => item.status === "published");
  await db.query(
    "UPDATE jee_automation.poll_schedule_runs SET status=$2,completed_at=now() WHERE id=$1",
    [run.run_id, allPublished ? "published" : "partial"]
  );
  return results;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runDailyPollLoop().then((result) => {
    console.log(JSON.stringify(result));
  }).catch((error) => {
    console.error("Daily JEE poll loop failed:", error.message);
    process.exitCode = 1;
  });
}
