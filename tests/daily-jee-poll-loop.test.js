import test from "node:test";
import assert from "node:assert/strict";
import { fingerprintQuestion, runDailyPollLoop, validateQuizPoll } from "../scripts/daily-jee-poll-loop.js";

const validPoll = {
  question: "What is the centre of the circle x² + y² - 4x - 6y = 0?",
  options: [{ text: "(2, 3)" }, { text: "(−2, −3)" }, { text: "(4, 6)" }],
  correct_option_id: 0,
  explanation: "Compare with x²+y²+2gx+2fy+c=0; centre is (−g,−f).",
  answer_key: "Option A. g=−2 and f=−3, so the centre is (2,3)."
};

function response(payload, ok = true, status = 200) {
  return { ok, status, json: async () => payload };
}

test("validates a complete quiz poll and rejects NEEDS_CHECK", () => {
  assert.deepEqual(validateQuizPoll(validPoll).correct_option_id, 0);
  assert.throws(() => validateQuizPoll({ ...validPoll, answer_key: "NEEDS_CHECK: mismatch" }), /Unverified/);
  assert.throws(() => validateQuizPoll({ ...validPoll, correct_option_id: 3 }), /correct_option_id/);
  assert.throws(() => validateQuizPoll({ ...validPoll, options: [{ text: "A" }, { text: "a" }] }), /Duplicate/);
});

test("question fingerprints normalize whitespace and case for no-repeat protection", () => {
  assert.equal(fingerprintQuestion("Circle   x² + y² = 25"), fingerprintQuestion("circle x² + y² = 25"));
  assert.notEqual(fingerprintQuestion("Circle x² + y² = 25"), fingerprintQuestion("Circle x² + y² = 16"));
});

test("publishing remains disabled by default; cleanup still runs", async () => {
  const calls = [];
  const db = { query: async (query) => { calls.push(query); return []; } };
  const requests = [];
  const result = await runDailyPollLoop({
    env: { DATABASE_URL: "postgres://test", TELEGRAM_BOT_TOKEN: "test-token", JEE_POLL_AUTOPUBLISH_ENABLED: "false" },
    sqlClient: db,
    now: new Date("2026-12-10T15:00:00.000Z"),
    fetchImpl: async (url, options) => { requests.push({ url, options }); return response({ ok: true, result: true }); },
    logger: { error() {} }
  });
  assert.match(result.skipped, /remains disabled/);
  assert.equal(requests.filter((item) => item.url.includes("/sendPoll")).length, 0);
  assert.equal(calls.some((query) => query.includes("claim_daily_poll_run")), false);
});

test("deletes already-absent Telegram messages as successful cleanup", async () => {
  const calls = [];
  const db = {
    query: async (query, params) => {
      calls.push({ query, params });
      if (query.includes("claim_due_poll_deletions")) return [{
        poll_id: 77, channel_chat_id: "@test-channel", telegram_message_id: 987,
        delete_at: "2026-12-10T15:00:00.000Z", attempt: 1
      }];
      return [];
    }
  };
  const result = await runDailyPollLoop({
    env: { DATABASE_URL: "postgres://test", TELEGRAM_BOT_TOKEN: "test-token", JEE_POLL_AUTOPUBLISH_ENABLED: "false" },
    sqlClient: db,
    fetchImpl: async () => response({ ok: false, description: "Bad Request: message to delete not found" }, false, 400),
    logger: { error() {} }
  });
  assert.equal(result.deleted, 1);
  assert.equal(calls.some((call) => call.query.includes("finish_poll_deletion($1, true, NULL)")), true);
});

test("refuses to publish when Gemini repeats a previously used question four times", async () => {
  let geminiCalls = 0;
  const db = {
    query: async (query) => {
      if (query.includes("claim_due_poll_deletions")) return [];
      if (query.includes("claim_daily_poll_run")) return [{
        run: {
          run_id: 10, schedule_key: "jee-poll-loop:2026-12-11", status: "generating",
          selected_subjects: ["Physics", "Maths"],
          topic_snapshot: { Physics: "Kinematics", Maths: "Circle" }
        }
      }];
      if (query.includes("SELECT * FROM jee_automation.poll_publication_jobs")) return [{ id: 300, status: "queued" }];
      if (query.includes("SELECT question FROM jee_automation.polls")) return [{ question: validPoll.question }];
      if (query.includes("SELECT id FROM jee_automation.polls WHERE question_fingerprint")) return [{ id: 88 }];
      if (query.includes("SELECT status FROM jee_automation.poll_publication_jobs")) return [{ status: "failed" }, { status: "failed" }];
      return [];
    }
  };
  const fetchImpl = async (url) => {
    if (url.includes("generativelanguage.googleapis.com")) {
      geminiCalls += 1;
      return response({ candidates: [{ content: { parts: [{ text: JSON.stringify(validPoll) }] } }] });
    }
    throw new Error("Telegram must not be called for duplicate questions");
  };
  const result = await runDailyPollLoop({
    env: {
      DATABASE_URL: "postgres://test", TELEGRAM_BOT_TOKEN: "test-token",
      TELEGRAM_OWNER_CHAT_ID: "private-owner", TELEGRAM_CHANNEL_CHAT_ID: "@test-channel",
      POLL_OWNER_TELEGRAM_ID: "12345", GEMINI_API_KEY: "test-key",
      JEE_POLL_AUTOPUBLISH_ENABLED: "true"
    },
    sqlClient: db, fetchImpl, logger: { error() {} }
  });
  assert.equal(geminiCalls, 8);
  assert.equal(result.published, 0);
});

test("sends exactly two anonymous quiz polls with 24-hour close dates when explicitly enabled", async () => {
  const now = new Date("2026-12-10T15:00:00.000Z");
  const dbCalls = [];
  const jobIds = new Map();
  let nextJobId = 100;
  let nextPollId = 200;
  const db = {
    query: async (query, params = []) => {
      dbCalls.push({ query, params });
      if (query.includes("claim_due_poll_deletions")) return [];
      if (query.includes("claim_daily_poll_run")) return [{
        run: {
          run_id: 9,
          schedule_key: "jee-poll-loop:2026-12-10",
          status: "generating",
          selected_subjects: ["Chemistry", "Physics"],
          topic_snapshot: { Chemistry: "Atomic Structure", Physics: "Kinematics" }
        }
      }];
      if (query.includes("INSERT INTO jee_automation.poll_publication_jobs")) {
        const key = params[3];
        if (!jobIds.has(key)) jobIds.set(key, nextJobId++);
        return [];
      }
      if (query.includes("SELECT * FROM jee_automation.poll_publication_jobs")) {
        return [{ id: jobIds.get(params[0]), status: "queued" }];
      }
      if (query.includes("INSERT INTO jee_automation.polls")) return [{ id: nextPollId++ }];
      if (query.includes("mark_poll_published")) return [{ ok: true }];
      if (query.includes("SELECT status FROM jee_automation.poll_publication_jobs")) return [{ status: "published" }, { status: "published" }];
      return [];
    }
  };
  const telegramCalls = [];
  const fetchImpl = async (url, options) => {
    const body = JSON.parse(options.body);
    if (url.includes("generativelanguage.googleapis.com")) {
      const poll = { ...validPoll, question: `A JEE question for ${body.contents[0].parts[0].text.includes("Atomic Structure") ? "Atomic Structure" : "Kinematics"}?` };
      return response({ candidates: [{ content: { parts: [{ text: JSON.stringify(poll) }] } }] });
    }
    const method = url.split("/").pop();
    telegramCalls.push({ method, body });
    if (method === "sendPoll") return response({ ok: true, result: { message_id: telegramCalls.length + 1000, poll: { id: `poll-${telegramCalls.length}` } } });
    return response({ ok: true, result: { message_id: telegramCalls.length + 1000 } });
  };
  const result = await runDailyPollLoop({
    env: {
      DATABASE_URL: "postgres://test",
      TELEGRAM_BOT_TOKEN: "test-token",
      TELEGRAM_OWNER_CHAT_ID: "private-owner",
      TELEGRAM_CHANNEL_CHAT_ID: "@test-channel",
      POLL_OWNER_TELEGRAM_ID: "12345",
      GEMINI_API_KEY: "test-key",
      JEE_POLL_AUTOPUBLISH_ENABLED: "true"
    },
    sqlClient: db,
    fetchImpl,
    now,
    clock: () => now,
    logger: { error() {} }
  });
  const polls = telegramCalls.filter((call) => call.method === "sendPoll");
  assert.equal(polls.length, 2);
  assert.equal(polls.every((call) => call.body.type === "quiz" && call.body.is_anonymous === true), true);
  assert.equal(polls.every((call) => call.body.close_date === Math.floor(now.getTime() / 1000) + 86400), true);
  assert.equal(telegramCalls.filter((call) => call.method === "sendMessage").length, 2);
  assert.equal(result.published, 2);
  assert.equal(dbCalls.some((call) => call.query.includes("mark_poll_published")), true);
});
