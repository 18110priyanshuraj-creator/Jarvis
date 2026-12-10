# Daily JEE Quiz Poll Loop

## Current safety state

This workflow is opt-in and public publishing is disabled unless the repository variable
`JEE_POLL_AUTOPUBLISH_ENABLED` is explicitly set to `true`. The workflow itself does not
run unless `JEE_POLL_SCHEDULER_ENABLED=true`. Keep both false while staging.

The GitHub Actions schedule is `0 15 * * *` UTC, which corresponds to 20:30
Asia/Kolkata every day, including Sunday. GitHub-hosted schedules can start late under
platform load; they are not a hard real-time scheduler. The 24-hour Telegram poll
`close_date` and Neon `delete_at` are computed from the actual successful publish time.

## Syllabus command format

The intended private-owner command is:

```text
/poll syllabus Physics: Circle; Kinematics; Laws of Motion | Chemistry: Mole Concept; Atomic Structure; Chemical Bonding | Maths: Sets; Functions; Trigonometry
```

- Use semicolons or commas between topics.
- Include all three subject sections in one update.
- The database stores ordered topics, a versioned syllabus, and an independent cursor for
  each subject.
- Replacing the syllabus creates a new version and resets the three cursors to the start.
- Manual `/poll <topic>` remains a one-off private review request.

The Neon migration creates `poll_syllabi`, `poll_syllabus_topics`,
`poll_loop_state`, `poll_schedule_runs`, and `poll_publication_jobs`.
The `claim_daily_poll_run` database function atomically reserves one run per IST date
and advances only the selected subject cursors.

## Daily subject rotation

The repeating three-day sequence is anchored once to Monday, 7 December 2026, and continues continuously across week boundaries (it does not reset every Monday):

| Day | Subjects |
|---|---|
| Monday | Physics + Maths |
| Tuesday | Chemistry + Physics |
| Wednesday | Maths + Chemistry |
| Thursday | Physics + Maths |
| Friday | Chemistry + Physics |
| Saturday | Maths + Chemistry |
| Sunday | Physics + Maths |

Each subject advances its own cursor by one topic per scheduled day. When a subject reaches
the final topic, the next selection wraps to its first topic. The schedule key is unique per
Asia/Kolkata calendar date, preventing a duplicate run from consuming additional topics.

## 24-hour close and deletion

After Telegram successfully accepts a channel quiz poll, the runner stores:

- `channel_chat_id`
- `telegram_message_id`
- `telegram_poll_id`
- `published_at`
- `delete_at = published_at + interval '24 hours'`
- `delete_status = 'pending'`

Telegram's native Quiz Poll receives `close_date = floor(published_at / 1 second) + 86400`.
At the next 20:30 run, the worker claims due rows with `FOR UPDATE SKIP LOCKED`, calls
Telegram `deleteMessage`, and records success. An already-absent message is treated as
success; other failures retry and become terminal after five attempts. The database claim
is idempotent and safe against overlapping scheduler invocations.

A network timeout after `sendPoll` is marked `uncertain` rather than automatically resent:
Telegram may have accepted the poll even if the response was lost. This intentionally favors
avoiding duplicate public posts over blind retries.

## GitHub Actions configuration

The workflow file is `.github/workflows/daily-jee-poll-loop.yml`. It runs at 15:00 UTC
(20:30 IST), but only when the repository variable `JEE_POLL_SCHEDULER_ENABLED` equals
`true`. Scheduled workflows execute from the repository's default branch, so this workflow
will not become a live scheduler until its pull request is reviewed and merged or the same
runner is deployed as a separate scheduled service. No Make.com scenario slot is consumed.

Configure these repository secrets:

| Secret | Purpose |
|---|---|
| `JEE_POLL_DATABASE_URL` | Neon connection string for the intended branch and least-privilege role |
| `JEE_POLL_TELEGRAM_BOT_TOKEN` | Telegram bot token |
| `JEE_POLL_OWNER_CHAT_ID` | Private chat receiving answer keys |
| `JEE_POLL_CHANNEL_CHAT_ID` | Destination channel chat ID |
| `JEE_POLL_OWNER_TELEGRAM_ID` | Owner ID used to load the active syllabus |
| `JEE_POLL_GEMINI_API_KEY` | Gemini key for question generation |

Configure these repository variables:

| Variable | Safe default / purpose |
|---|---|
| `JEE_POLL_SCHEDULER_ENABLED` | `false`; set `true` only to start the workflow |
| `JEE_POLL_AUTOPUBLISH_ENABLED` | `false`; separate explicit public-posting approval toggle |
| `JEE_POLL_CLEANUP_ENABLED` | `true`; allow due-message cleanup independently of publishing |
| `JEE_POLL_GEMINI_MODEL` | Optional model override; defaults to `gemini-3.5-flash` |

To enable live 20:30 posting, first apply and verify the migration on the intended database,
authorize the Make PostgreSQL connection to that same branch, confirm the bot is an admin
with delete rights in the channel, and set both scheduler and auto-publish variables to
`true`. Do not set the auto-publish variable during test runs. The workflow is deliberately
not enabled by this change.

## Staging and activation boundary

The schema/functions were applied to the isolated Neon branch
`batch-pdf-question-pipeline-staging`, not production. The migration is committed in this
branch as `db/migrations/0004_jee_poll_loop.sql`.

A separate PostgreSQL connection request was opened in Make for the staging branch. It must
be authorized in Make before Scenario 05 can call the new syllabus function. Scenario 05's
existing production PostgreSQL connection must not be silently redirected to staging or
production data. Until that connection is authorized and the command route is wired, the
Telegram syllabus command is not live.

Scenarios 04 and 05 remain Active; Scenarios 06, 07 and 08 remain Inactive. This scheduler
does not consume a Make active slot. No public test polls were sent by the runner tests.
