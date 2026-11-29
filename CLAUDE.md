# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

- `npm run dev` — start the dev server (`tsx watch`) against `src/index.ts`, piped through `pino-pretty`
- `npm run build` — bundle with `tsup` to `dist/`
- `npm run start` — run the built `dist/index.js`
- `npm run lint` — Biome format + lint with autofix on `src/`
- `npm run check-ts` — type-check (`tsc --noEmit`)

No test runner is configured.

## Tech stack

Express 5, `@modelcontextprotocol/sdk` + `zod` (MCP server), Knex + `pg` (Postgres, hosted on Neon), `jsonwebtoken` (auth), `resend` (email), `web-push` (Web Push with VAPID), `luxon` (dates in each person's own time zone), TypeScript (`NodeNext` module resolution), Biome (format + lint). There are no git hooks — husky was removed because it was never configured to run anything. `npm run lint` and `npm run check-ts` are manual; nothing runs automatically on commit or push.

## Architecture

App data lives in Hasura GraphQL (the frontend talks to Hasura directly), and the schema and Hasura metadata are code in the **Progress-Tracker-Hasura** repo. This service issues Hasura-compatible JWTs, handles account flows, and serves the few REST routes outside services must call: `/health`, `/cron/tick`, `/hooks/push`, `/hooks/comment`, `/hooks/block-action` (notification buttons), `/mcp`, and the Google Drive sign-in routes under `/drive`. Don't add other REST routes for app data. Hosted on Render's free plan (sleeps after ~15 idle minutes, no persistent disk — keep all state in Postgres); `main` auto-deploys.

### Routing
[src/index.ts](src/index.ts) is the entrypoint: sets up Express middleware (`cors`, `helmet`, `pino-http`, `express.json()`) and mounts the single feature router:
- `/auth` → [src/auth/route.ts](src/auth/route.ts)
- `/health`, `/cron/tick`, `/hooks/push` → [src/notifications/route.ts](src/notifications/route.ts) (mounted at the root)
- `POST /mcp` → [src/mcp/route.ts](src/mcp/route.ts) (mounted at the root)
- `POST /hooks/comment` → [src/comments/route.ts](src/comments/route.ts) (mounted at the root)
- `/drive/connect-url`, `/drive/callback`, `/drive/picker-token`, `/drive/disconnect` → [src/drive/route.ts](src/drive/route.ts) (mounted at the root)
- `POST /hooks/block-action` → [src/schedule/route.ts](src/schedule/route.ts) (mounted at the root)

### Feature folder pattern
Each feature lives under `src/<feature>/` with `controller.ts` (route handlers) and `route.ts` (wires handlers to an Express `Router`, exported as default). Route paths are verb-style rather than RESTful (e.g. `POST /auth/login`) — follow that style when adding endpoints.

### Notifications
- [push.ts](src/notifications/push.ts) `pushNotification(id)`: skips if already pushed, push is off, or the person is asleep (between their usual sleep and wake times; `test`, `block_start` and `check_in` still go through); sends to every `push_subscriptions` row, deletes ones that answer 404/410, bumps `failure_count` on other errors, and sets `pushed_at` when at least one device got it. A notification's `actions` become buttons, each a signed link (see Schedule).
- [reminders.ts](src/notifications/reminders.ts) keeps the due-cards summaries (`morningMessage`, `eveningMessage`) used when a person has no blocks that day; the timing lives in `src/schedule/`.
- [settings.ts](src/notifications/settings.ts) `getSettings` returns the switches `push_enabled`, `morning_plan`, `night_recap`, `block_reminders`, `check_ins`. The old `morning_time`, `evening_time` and quiet hour columns are no longer read.
- `/hooks/push` always answers 200 once the secret matches, so Hasura doesn't retry things a retry can't fix.

### MCP (Claude updates the board)
- `POST /mcp` is an MCP server over **Streamable HTTP in stateless mode**: [route.ts](src/mcp/route.ts) builds a fresh `McpServer` + transport per request (JSON responses, no sessions; GET/DELETE answer 405). It requires `Authorization: Bearer <personal token>` and answers 401 otherwise. Users create tokens on the website's "Connect Claude" page; only a SHA-256 hash is stored in `mcp_tokens` (table and permissions in Progress-Tracker-Hasura). [context.ts](src/mcp/context.ts) hashes the bearer token, finds its `user_id` (refreshing `last_used_at` at most every 5 minutes) and runs the request inside an `AsyncLocalStorage`, so every tool works on that user's board.
- [server.ts](src/mcp/server.ts) registers the 29 tools (`list_projects`, `get_project` (a project's brief for its Claude manager), `get_today`, `get_waiting_comments`, `get_board`, `get_card`, `list_areas`, `create_project`, `create_area`, `create_card`, `update_card`, `add_comment`, `set_daily_note`, `send_notification`, and the Drive tools `list_drive_files`, `read_drive_file`, `update_drive_file`, `create_drive_file` from [drive.ts](src/mcp/drive.ts), the schedule tools `get_schedule`, `get_day`, `plan_block`, `add_block`, `move_block`, `check_in`, `add_usual_block`, `change_usual_block` from [schedule.ts](src/mcp/schedule.ts), and the progress tools `record_scores`, `get_skills`, `get_progress` from [progress.ts](src/mcp/progress.ts)), each with `title`, `readOnlyHint` and `destructiveHint` annotations. **There are no delete tools on purpose.** `get_waiting_comments` returns cards whose newest owner comment is newer than Claude's newest comment (oldest first, with full thread) plus `project_briefs` (each card's project brief, `projects.claude_brief`); a half-hourly Claude scheduled task uses it to answer comments, and `get_today` lists the same keys as `waiting_for_claude`.
- [board.ts](src/mcp/board.ts) does the data access with Knex, always scoped to the token's user via `ownerId()`; writes are marked `created_by`/`author = 'claude'`; cards are addressed by key (`STORY-12`), never uuid; dates are `YYYY-MM-DD` in the owner's own day. A `ToolError` becomes a readable `isError` result; anything else becomes a generic error.
- It talks to Postgres directly rather than through Hasura with the admin secret: same database and same triggers (card numbers, `done_on`, the `notification_created` push), one less secret on Render.

### Live comment replies
- Hasura's `comment_created` event trigger posts every `card_comments` insert to `/hooks/comment` (same `x-hook-secret` as `/hooks/push`). Only `author = 'me'` comments on boards of `CLAUDE_TRIGGER_USER_ID` count.
- [fire.ts](src/comments/fire.ts) fires almost at once (3 s pause against double submits; comments during a run join one follow-up fire at least 60 s after the last, in-memory timer) and POSTs to `CLAUDE_TRIGGER_URL` (the owner's Claude routine "answer card comments", API trigger) with `Authorization: Bearer $CLAUDE_TRIGGER_TOKEN` and a short `text`. The routine runs on the owner's Claude subscription with the Progress Tracker connector and answers via `get_waiting_comments` / `add_comment`. Optional `CLAUDE_TRIGGER_BETA` adds an `anthropic-beta` header. The response status is logged as "claude routine fired", and its `claude_code_session_url` is saved on each card as `cards.claude_session_url` (the card panel links to it so the owner can continue in that session).

### Google Drive (story files)
- Each user connects their own Google account on the website (`/settings/drive`). Only the `drive.file` scope is requested, so the app reaches just the files and folders the user picks in Google's Picker (saved by the website in `drive_files`) and files it creates. The Google Cloud project has no billing account; the Drive and Picker APIs are free.
- [google.ts](src/drive/google.ts): the OAuth code flow (`state` is a 10-minute JWT carrying the user id), the refresh token stored AES-256-GCM encrypted with `DRIVE_TOKEN_KEY` in `google_drive_connections.refresh_token_enc` (not exposed through GraphQL), an in-memory access-token cache, and plain `fetch` calls to the Drive API (no googleapis library). An `invalid_grant` on refresh deletes the connection so the website shows "connect again".
- Google Docs are read by exporting `text/markdown` and written by uploading Markdown onto the Doc; other files are read and written as they are. Writes replace the whole file in place, and Drive keeps the old version in its history.

### Schedule (everyone's own day, blocks, reminders)
- Each person's day is `day_settings` (tables and SQL functions in Progress-Tracker-Hasura). [day.ts](src/schedule/day.ts) reads it through the database's `pt_settings`, so both agree: time zone, the day change (an hour after the latest usual sleep, never before midnight), wake and sleep (optionally different at weekends). `logicalDay`, `minutesIntoDay`, `isAsleep` and the 12-hour `clockLabel` work from it. Nothing is fixed to Pakistan time any more.
- [reminders.ts](src/schedule/reminders.ts) `runUserTick(userId)` runs on every cron tick for everyone `tickUsers()` returns (people with projects, a usual week or day settings): it makes today's and tomorrow's `day_blocks` (`pt_ensure_day`), marks earlier days' unanswered blocks `missed`, sends the morning plan once they're awake (`morning:<day>`) and the night recap half an hour before sleep (`recap:<day>`), each only if switched on, and sets the block timers. Without blocks that day the plan and recap fall back to the due-cards summaries.
- [timers.ts](src/schedule/timers.ts) looks 11 minutes ahead (and 10 back, so a block added or moved between ticks still gets its reminder, worded "started at") and sets an in-memory `setTimeout` for each block start (`start:<id>:<epoch ms>`) and end (`checkin:<id>`, 20 s after the end), so reminders go out on the minute while the cron stays at 10 minutes. A timer re-reads the block before sending, so answered, skipped, moved or lengthened blocks are skipped. When one block ends as the next starts, the start notification also asks about the first ("Was Review done?", buttons `prevdone` and `snooze`) and its separate check-in is skipped. `index.ts` runs a tick for everyone 3 s after boot, since a restart loses the timers.
- [actions.ts](src/schedule/actions.ts): `actionUrl` signs `{sub, block, act, purpose: "block-action"}` with `JWT_SECRET` for 18 hours on `API_PUBLIC_URL/hooks/block-action?t=…`; the service worker POSTs it from a notification button. Actions: `done`, `partly` (half the time, on a quarter hour), `skip`, `prevdone`, `snooze` (15 minutes from now or from its start, `edited`). Answering an answered block changes nothing. The `t` query value is redacted from logs.
- MCP schedule tools in [schedule.ts](src/mcp/schedule.ts): `get_schedule`, `get_day`, `plan_block`, `add_block`, `move_block`, `check_in`; day blocks are addressed by the id `get_day` returns. `add_usual_block` and `change_usual_block` edit the usual week (blocks by the id `get_schedule` returns, weekdays as names like `Mon`); there is no delete, so a block is paused instead, and the database's triggers move the coming untouched days along.
- MCP progress tools in [progress.ts](src/mcp/progress.ts): `record_scores` saves skill scores (`skill_scores`, table in Progress-Tracker-Hasura) as `score` out of `out_of`, reusing an existing skill's spelling when only the case differs; `get_skills` returns each skill's latest, first and best percent with 7- and 30-day changes; `get_progress` sums any stretch of up to 92 days (time against weekly goals, blocks kept with the website's counting rule, routines, cards done, score changes, blocks kept per day). The MCP request context (`requestUser` in [context.ts](src/mcp/context.ts)) carries the person's id, time zone and day change, so `today()` in board.ts is their today, and `get_today` lists `blocks_today`.

### Shared middleware
[src/middleware/auth.ts](src/middleware/auth.ts) exports the single `authMiddleware` used by every protected route — it verifies the JWT (`jwt.verify(token, process.env.JWT_SECRET)`) and sets `req.user = { id: decoded.sub }`. Import it as `../middleware/auth`; do not add per-feature copies. The `auth` login/register/forgot-password/reset-password routes are intentionally unprotected — only `GET /auth/me` is guarded.

### Auth
- Passwords are hashed/verified via Postgres's `pgcrypto` extension directly in SQL (`crypt(?, gen_salt('bf'))` on insert, `password = crypt(?, password)` on compare) — not in JS, despite `bcryptjs` being a listed dependency.
- Login issues a JWT (`jsonwebtoken`, 7-day expiry) with Hasura-style claims (`https://hasura.io/jwt/claims`).
- `req.user` is typed via declaration merging in [src/types/express.d.ts](src/types/express.d.ts) (`declare global { namespace Express { interface Request { user?: { id: string } } } }`).
- Forgot/reset password: [src/auth/controller.ts](src/auth/controller.ts) generates a random token, stores its SHA-256 hash + expiry in a `password_resets` table, and emails a reset link via [src/auth/mail.ts](src/auth/mail.ts) (Resend). `forgot-password` always returns a generic response regardless of whether the email exists, to avoid user enumeration.

### DB access
[src/config/db.ts](src/config/db.ts) exports a single Knex instance (`pg`) configured from `PG_CONNECTION_STRING`. There is no migration framework and no schema files in the repo — table schemas (`users`, `password_resets`) must be inferred from the queries; schema changes are run manually against Neon. The v2 tables (projects, cards, notifications, push_subscriptions, notification_settings, …) are created by migrations in Progress-Tracker-Hasura; this API reads and writes them directly with Knex. Inserting into `notifications` fires the Hasura event trigger `notification_created`, even when the insert comes from here.

### Env vars
`PG_CONNECTION_STRING`, `JWT_SECRET`, `RESEND_API_KEY`, `RESEND_FROM_EMAIL`, `FRONTEND_URL` (used to build the password-reset link), `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`, `CRON_SECRET` (the `?key=` cron-job.org sends), `HOOK_SECRET` (the `x-hook-secret` header Hasura's event triggers send), `CLAUDE_TRIGGER_URL`, `CLAUDE_TRIGGER_TOKEN`, `CLAUDE_TRIGGER_USER_ID` (live comment replies; the token is set by the owner in Render), `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` (set by the owner in Render), `GOOGLE_API_KEY` (Picker only), `GOOGLE_APP_ID` (the Google Cloud project number), `DRIVE_REDIRECT_URL` (`<api>/drive/callback`), `DRIVE_TOKEN_KEY` (32 random bytes, base64), `API_PUBLIC_URL` (this service's public URL, for notification button links). Locally in `.env` (gitignored); in production they are Render environment variables.

## Conventions

- Biome: 2-space indent, 120-char line width, no bracket spacing (`{foo}` not `{ foo }`).
- Comments follow the [Airbnb JS style guide](https://github.com/airbnb/javascript#comments):
  - `/** ... */` for multi-line comments, `//` for single-line ones. Don't write a multi-line comment as a stack of `//` lines.
  - Put a single-line comment on its own line above its subject, with a blank line before it unless it's the first line of a block.
  - Start every comment with a space after the `//` or `*`.
  - Prefix actionable comments: `// TODO:` for a solution still to be implemented, `// FIXME:` for a problem that needs revisiting. Plain comments are for explanation, not open work items.
- Don't shorten a comment just to fit one line — if the *why* is load-bearing and not inferable from the code (deployment quirks, protocol details, security reasoning), keep the detail and use a `/** ... */` block. Biome's 120-char width doesn't reflow comments.
- Only the `me` handler wraps logic in `try/catch` and returns JSON with an explicit status code — `login`/`register`/`forgot-password`/`reset-password` currently don't (pre-existing inconsistency, not a pattern to intentionally break from without reason).
- No request-body validation library is actually wired up (`express-validator` is a dependency but unused) — handlers destructure `req.body` directly.
- Several listed dependencies are entirely unused in `src/` (`axios`, `bcryptjs`, `envalid`, `express-rate-limit`, `express-validator`, `http-status-codes`) — don't take their presence as a signal they're part of the stack.

## Issue workflow

Follow this exact sequence when picking up a GitHub issue in this repo. Never commit directly to `main` — always via a branch and PR.

1. `git pull` on `main` before starting anything.
2. Run `npm run lint` and `npm run check-ts` on the freshly pulled code. If either reports pre-existing errors, stop and fix those first — do not start the requested issue on top of a broken base.
3. Once the base is clean, read the GitHub issue (`gh issue view <number>`) to understand the actual problem before writing any code.
4. Create a new branch off `main` for the fix.
5. Implement the fix on that branch.
6. Hand the change over to the user to test. **The user does the testing — do not try to verify the fix yourself**, and do not start a dev server or exercise the flow to check it. Say what changed and what is worth looking at, then stop and wait.
7. Only after the user has said the change works, run `npm run lint`, `npm run check-ts`, and `npm run build`.
8. Commit the change.
9. Push and open a PR whose body includes `Fixes #<issue-number>` (or `Closes`/`Resolves`) so the issue auto-closes when the PR merges.

**Never commit before the user has confirmed the change works.** Waiting is the default — do not commit speculatively, and do not read a general remark ("looks good", "fine so far") as a test result. If it is unclear whether they actually ran it, ask.

When writing the PR's testing section, describe only what was actually done: the checks from step 7 are yours to claim, the manual testing is the user's. Do not write that something was verified in a browser on the strength of an ambiguous reply.
