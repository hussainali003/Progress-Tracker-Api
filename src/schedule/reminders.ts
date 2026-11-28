import {DateTime} from "luxon";

import {pg} from "../config/db";
import {eveningMessage, morningMessage, openCards} from "../notifications/reminders";
import {getSettings} from "../notifications/settings";
import {dayMinutes, durationLabel, getUserDay, logicalDay, minutesIntoDay, pairFor, timeIn, type UserDay} from "./day";
import {scheduleBlockTimers} from "./timers";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

async function insertDaily(
  userId: number,
  kind: "morning" | "evening",
  key: string,
  message: {title: string; body: string},
) {
  const rows = await pg("notifications")
    .insert({user_id: userId, kind, title: message.title.slice(0, 120), body: message.body, url: "/", dedupe_key: key})
    .onConflict(["user_id", "dedupe_key"])
    .ignore()
    .returning("id");
  return rows.length > 0;
}

function dayBlocks(userId: number, day: string) {
  return pg("day_blocks as b")
    .leftJoin("projects as p", "p.id", "b.project_id")
    .where({"b.user_id": userId, "b.day": day})
    .orderBy("b.starts_at")
    .select(
      "b.id",
      "b.title",
      "b.kind",
      "b.status",
      "b.starts_at",
      "b.minutes",
      "b.minutes_done",
      "b.check_in",
      "p.name as project",
    );
}

// "Good morning. 5 blocks today" with the first block and what's due; without blocks, the old due-cards summary.
export async function morningPlan(userId: number, day: UserDay, today: string) {
  const blocks = (await dayBlocks(userId, today)).filter((b) => b.kind !== "claude" && b.status !== "skipped");
  const cards = await openCards(userId);
  if (blocks.length === 0) return morningMessage(cards, today);
  const first = blocks[0];
  const dueToday = cards.filter((c) => c.due_date === today).length;
  const overdue = cards.filter((c) => c.due_date && c.due_date < today).length;
  const review = cards.filter((c) => c.status === "review").length;
  const extra = [
    dueToday ? `${dueToday} due today` : "",
    overdue ? `${overdue} overdue` : "",
    review ? `${review} waiting for your review` : "",
  ].filter(Boolean);
  return {
    title: `Good morning. ${plural(blocks.length, "block")} today`,
    body: `First: ${first.title} at ${timeIn(day, first.starts_at)}.${extra.length ? ` Cards: ${extra.join(", ")}.` : ""}`,
  };
}

// "Today: 4 of 5 blocks kept" with time per project, cards done and tomorrow's first block.
export async function nightRecap(userId: number, day: UserDay, today: string) {
  const blocks = await dayBlocks(userId, today);
  const checkable = blocks.filter((b) => b.check_in);
  if (checkable.length === 0) return eveningMessage(await openCards(userId), today);
  const now = Date.now();
  const counted = checkable.filter(
    (b) => !["planned", "started"].includes(b.status) || new Date(b.starts_at).getTime() + b.minutes * 60_000 <= now,
  );
  const kept = counted.filter((b) => b.status === "done" || b.status === "partly");
  const waiting = counted.filter((b) => b.status === "planned" || b.status === "started").length;
  const byProject = new Map<string, number>();
  for (const b of kept)
    if (b.project) byProject.set(b.project, (byProject.get(b.project) ?? 0) + (b.minutes_done ?? 0));
  const time = [...byProject.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 2)
    .map(([name, m]) => `${durationLabel(m)} on ${name}`);
  const [{count: doneCount}] = await pg("cards as c")
    .join("projects as p", "p.id", "c.project_id")
    .where({"p.user_id": userId, "c.done_on": today})
    .count<{count: string}[]>("c.id as count");
  const tomorrow = (await dayBlocks(userId, DateTime.fromISO(today).plus({days: 1}).toISODate() as string)).find(
    (b) => b.kind !== "claude",
  );
  const parts = [
    time.length ? `${time.join(", ")}.` : "",
    `${plural(Number(doneCount), "card")} done.`,
    waiting ? `${waiting === 1 ? "1 block still needs" : `${waiting} blocks still need`} a check-in.` : "",
    tomorrow ? `Tomorrow starts at ${timeIn(day, tomorrow.starts_at)} with ${tomorrow.title}.` : "",
  ].filter(Boolean);
  return {title: `Today: ${kept.length} of ${plural(counted.length, "block")} kept`, body: parts.join(" ")};
}

/**
 * One tick for one person: make today's and tomorrow's blocks from their usual week, mark yesterday's unanswered
 * blocks as missed, send the morning plan once they're awake and the night recap half an hour before they sleep
 * (dedupe keys make later ticks no-ops), and set exact timers for block reminders in the next few minutes.
 */
export async function runUserTick(userId: number) {
  const day = await getUserDay(userId);
  const now = DateTime.now();
  const today = logicalDay(day, now);
  await pg.raw("select public.pt_ensure_day(?, ?::date), public.pt_ensure_day(?, ?::date + 1)", [
    userId,
    today,
    userId,
    today,
  ]);
  await pg("day_blocks")
    .where("user_id", userId)
    .where("day", "<", today)
    .whereIn("status", ["planned", "started"])
    .where("check_in", true)
    .update({status: "missed"});

  const settings = await getSettings(userId);
  const sent: string[] = [];
  const into = minutesIntoDay(day, now);
  const {wake, sleep} = pairFor(day, today);
  const wakeAt = dayMinutes(wake, day.change);
  const recapAt = dayMinutes(sleep, day.change) - 30;

  // The morning plan is pointless once the recap is due, so it is skipped after that.
  if (settings.morning_plan && into >= wakeAt && into < recapAt) {
    const message = await morningPlan(userId, day, today);
    if (message && (await insertDaily(userId, "morning", `morning:${today}`, message))) sent.push("morning");
  }
  if (settings.night_recap && into >= recapAt) {
    const message = await nightRecap(userId, day, today);
    if (message && (await insertDaily(userId, "evening", `recap:${today}`, message))) sent.push("recap");
  }
  await scheduleBlockTimers(userId, settings);
  return sent;
}

// Everyone the tick looks after: people with projects, a usual week, or day settings.
export async function tickUsers(): Promise<number[]> {
  const rows = await pg.raw(
    `select user_id from projects where status <> 'archived'
     union select user_id from schedule_blocks
     union select user_id from day_settings`,
  );
  return rows.rows.map((r: {user_id: number}) => r.user_id);
}
