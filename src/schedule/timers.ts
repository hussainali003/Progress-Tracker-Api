import {pg} from "../config/db";
import type {NotificationSettings} from "../notifications/settings";
import {getUserDay, timeIn} from "./day";

/**
 * Exact-time block reminders. The 10-minute cron tick (and a run at boot) looks 11 minutes ahead and sets a timer
 * for each block start and each block end in that window, so a 12:00 reminder goes out at 12:00 rather than at the
 * next tick. Timers live in memory; a restart loses them, but the boot run sets them again. Anything that fell due in
 * the last 10 minutes (a block added or moved between ticks, or during a restart) is sent at once, worded as
 * "started at". dedupe_key on notifications makes a second send a no-op.
 */
const timers = new Map<string, NodeJS.Timeout>();

// Check-ins already asked inside a "next block starts now" notification, so they don't get a second push.
const foldedCheckIns = new Set<string>();

// A block added or moved between two ticks can start before the next one; it still gets its reminder, just late.
const LOOK_BACK_MS = 10 * 60_000;
const LOOK_AHEAD_MS = 11 * 60_000;

// Check-ins wait a little after the block ends, so a back-to-back start can carry the question first.
const CHECK_IN_DELAY_MS = 20_000;

type Logger = {info: (obj: object, msg: string) => void; error: (obj: object, msg: string) => void};
let log: Logger = {info: () => {}, error: (obj, msg) => console.error(msg, obj)};
export function setTimerLogger(logger: Logger) {
  log = logger;
}

function schedule(key: string, at: number, run: () => Promise<void>) {
  if (timers.has(key)) return;
  const timer = setTimeout(
    () => {
      run()
        .catch((err) => log.error({err, key}, "block reminder failed"))
        .finally(() => timers.delete(key));
    },
    Math.max(0, at - Date.now()),
  );
  timers.set(key, timer);
}

export function pendingTimers(): number {
  return timers.size;
}

async function insertNotification(row: {
  user_id: number;
  kind: "block_start" | "check_in";
  title: string;
  body: string;
  url: string;
  day_block_id: string;
  dedupe_key: string;
  actions: {action: string; title: string; block_id: string}[];
}) {
  const inserted = await pg("notifications")
    .insert({...row, title: row.title.slice(0, 120), actions: JSON.stringify(row.actions)})
    .onConflict(["user_id", "dedupe_key"])
    .ignore()
    .returning("id");
  return inserted.length > 0;
}

async function openCards(blockId: string) {
  return pg("day_block_cards as dbc")
    .join("cards as c", "c.id", "dbc.card_id")
    .join("projects as p", "p.id", "c.project_id")
    .where("dbc.day_block_id", blockId)
    .where("dbc.finished", false)
    .whereNot("c.status", "done")
    .orderBy("dbc.sort_order")
    .select(pg.raw("p.key_prefix || '-' || c.number as key"), "c.title");
}

async function sendStart(blockId: string, startMs: number) {
  const b = await pg("day_blocks").where("id", blockId).first();
  if (!b || b.status !== "planned" || !b.remind || new Date(b.starts_at).getTime() !== startMs) return;
  const day = await getUserDay(b.user_id);
  const end = new Date(startMs + b.minutes * 60_000);
  const cards = await openCards(b.id);

  // A block that ends as this one starts gets its check-in folded into this notification.
  const prev = await pg("day_blocks")
    .where("user_id", b.user_id)
    .whereNot("id", b.id)
    .whereIn("status", ["planned", "started"])
    .where("check_in", true)
    .whereNull("checked_in_at")
    .whereRaw("abs(extract(epoch from (starts_at + make_interval(mins => minutes) - ?::timestamptz))) <= 60", [
      new Date(startMs).toISOString(),
    ])
    .first("id", "title", pg.raw("to_char(day, 'YYYY-MM-DD') as day"));
  const settings = await pg("notification_settings").where("user_id", b.user_id).first("check_ins");
  const foldPrev = prev && settings?.check_ins !== false;

  const late = Date.now() - startMs > 2 * 60_000;
  let body = `Until ${timeIn(day, end)}.`;
  if (cards.length) {
    body += ` Start with ${cards[0].key} ${cards[0].title}${cards.length > 1 ? ` and ${cards.length - 1} more` : ""}.`;
  }
  if (foldPrev) {
    body += ` Was ${prev.title} done?`;
    foldedCheckIns.add(prev.id);
  }
  const sent = await insertNotification({
    user_id: b.user_id,
    kind: "block_start",
    title: late ? `${b.title} started at ${timeIn(day, new Date(startMs))}` : `${b.title} starts now`,
    body: body.slice(0, 600),
    url: foldPrev ? `/?checkin=${prev.id}&day=${prev.day}` : "/",
    day_block_id: b.id,
    dedupe_key: `start:${b.id}:${startMs}`,
    actions: foldPrev
      ? [
          {action: "prevdone", title: `${prev.title} done`.slice(0, 30), block_id: prev.id},
          {action: "snooze", title: "Snooze 15 min", block_id: b.id},
        ]
      : [
          {action: "snooze", title: "Snooze 15 min", block_id: b.id},
          {action: "skip", title: "Skip today", block_id: b.id},
        ],
  });
  if (sent) log.info({block: b.id, user: b.user_id, folded: foldPrev ? prev.id : null}, "block start reminder");
}

async function sendCheckIn(blockId: string) {
  if (foldedCheckIns.has(blockId)) return;
  const b = await pg("day_blocks")
    .where("id", blockId)
    .first(
      "id",
      "user_id",
      "title",
      "starts_at",
      "minutes",
      "status",
      "check_in",
      "checked_in_at",
      pg.raw("to_char(day, 'YYYY-MM-DD') as day"),
    );
  if (!b || !b.check_in || b.checked_in_at || !["planned", "started"].includes(b.status)) return;
  const end = new Date(b.starts_at).getTime() + b.minutes * 60_000;

  // A block made longer ("15 more minutes") or moved gets a new timer at its new end.
  if (end > Date.now() + 60_000) return;
  const day = await getUserDay(b.user_id);
  const sent = await insertNotification({
    user_id: b.user_id,
    kind: "check_in",
    title: `How did ${b.title} go?`,
    body: `${timeIn(day, b.starts_at)} to ${timeIn(day, new Date(end))}. Tap to check in.`,
    url: `/?checkin=${b.id}&day=${b.day}`,
    day_block_id: b.id,
    dedupe_key: `checkin:${b.id}`,
    actions: [
      {action: "done", title: "Done", block_id: b.id},
      {action: "partly", title: "Partly", block_id: b.id},
    ],
  });
  if (sent) log.info({block: b.id, user: b.user_id}, "check-in reminder");
}

// Sets timers for one person's block starts and ends in the next 11 minutes.
export async function scheduleBlockTimers(userId: number, settings: NotificationSettings) {
  const now = Date.now();
  const from = new Date(now - LOOK_BACK_MS);
  const to = new Date(now + LOOK_AHEAD_MS);
  if (settings.block_reminders) {
    const starts = await pg("day_blocks")
      .where({user_id: userId, status: "planned", remind: true})
      .whereBetween("starts_at", [from, to])
      .select("id", "starts_at");
    for (const s of starts) {
      const at = new Date(s.starts_at).getTime();
      schedule(`start:${s.id}:${at}`, at, () => sendStart(s.id, at));
    }
  }
  if (settings.check_ins) {
    const ends = await pg("day_blocks")
      .where({user_id: userId, check_in: true})
      .whereIn("status", ["planned", "started"])
      .whereNull("checked_in_at")
      .whereRaw("starts_at + make_interval(mins => minutes) between ? and ?", [from, to])
      .select("id", "starts_at", "minutes");
    for (const e of ends) {
      const at = new Date(e.starts_at).getTime() + e.minutes * 60_000 + CHECK_IN_DELAY_MS;
      schedule(`checkin:${e.id}:${at}`, at, () => sendCheckIn(e.id));
    }
  }
}
