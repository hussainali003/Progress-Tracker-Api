import {DateTime} from "luxon";

import {pg} from "../config/db";
import {partlyMinutes} from "../schedule/actions";
import {clockLabel, dayMinutes, durationLabel, getUserDay, minutesOf} from "../schedule/day";
import {addDays, findArea, getProject, ownerId, ownerZone, parseKey, ToolError, today} from "./board";

/**
 * Schedule tools for MCP: the owner's day settings and usual week, each day's blocks with their cards and
 * check-ins, planning cards into blocks, one-off blocks, moving a day's block, checking in, and adding or changing
 * usual-week blocks. Day blocks are addressed by the id get_day returns, usual-week blocks by the id get_schedule
 * returns (cards stay addressed by key). Usual-week blocks are paused, never deleted: the database's triggers move
 * their coming untouched days along with every change.
 */

export const WEEKDAY_NAMES = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;
export type WeekdayName = (typeof WEEKDAY_NAMES)[number];
const OPEN = ["planned", "started"];

function daysLabel(mask: number): string {
  if (mask === 127) return "every day";
  if (mask === 31) return "weekdays";
  if (mask === 96) return "weekends";
  return WEEKDAY_NAMES.filter((_, i) => mask & (1 << i)).join(", ");
}

function localTime(at: Date | string): string {
  const t = DateTime.fromJSDate(new Date(at)).setZone(ownerZone());
  return clockLabel(t.hour * 60 + t.minute);
}

export function checkDate(date: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new ToolError(`"${date}" is not a date. Use YYYY-MM-DD.`);
}

export function checkTime(time: string) {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new ToolError(`"${time}" is not a time. Use HH:MM, 24-hour.`);
}

// The usual week's blocks with their project and area, as get_schedule and the usual-week tools show them.
function usualBlocks() {
  return pg("schedule_blocks as b")
    .leftJoin("projects as p", "p.id", "b.project_id")
    .leftJoin("areas as a", "a.id", "b.area_id")
    .where("b.user_id", ownerId())
    .orderBy("b.start_time")
    .select(
      "b.id",
      "b.title",
      "b.kind",
      "p.key_prefix as project",
      "a.name as area",
      "b.weekdays",
      pg.raw("to_char(b.start_time, 'HH24:MI') as start"),
      "b.minutes",
      "b.remind",
      "b.check_in",
      "b.paused",
    );
}

function publicUsualBlock(b: Awaited<ReturnType<typeof usualBlocks>>[number]) {
  return {
    id: b.id,
    title: b.title,
    kind: b.kind,
    project: b.project,
    area: b.area,
    days: daysLabel(b.weekdays),
    start: b.start,
    length: durationLabel(b.minutes),
    reminder: b.remind,
    check_in: b.check_in,
    paused: b.paused,
  };
}

export async function getSchedule() {
  const day = await getUserDay(ownerId());
  const blocks = await usualBlocks();
  const goals = await pg("projects")
    .where("user_id", ownerId())
    .whereNotNull("weekly_goal_minutes")
    .select("key_prefix as project", "weekly_goal_minutes");
  return {
    today: today(),
    your_day: {
      wake: day.wake,
      sleep: day.sleep,
      weekend_wake: day.weekendWake,
      weekend_sleep: day.weekendSleep,
      time_zone: day.zone,
      day_changes_at: clockLabel(day.change),
    },
    usual_week: blocks.map(publicUsualBlock),
    weekly_goals: goals.map((g) => ({project: g.project, hours: g.weekly_goal_minutes / 60})),
  };
}

async function blockCards(blockIds: string[]) {
  if (blockIds.length === 0) return new Map<string, unknown[]>();
  const rows = await pg("day_block_cards as dbc")
    .join("cards as c", "c.id", "dbc.card_id")
    .join("projects as p", "p.id", "c.project_id")
    .whereIn("dbc.day_block_id", blockIds)
    .orderBy("dbc.sort_order")
    .select(
      "dbc.day_block_id",
      pg.raw("p.key_prefix || '-' || c.number as key"),
      "c.title",
      "c.status",
      "dbc.finished",
      "dbc.added_by",
    );
  const map = new Map<string, unknown[]>();
  for (const r of rows) {
    const list = map.get(r.day_block_id) ?? [];
    list.push({key: r.key, title: r.title, status: r.status, finished: r.finished, added_by: r.added_by});
    map.set(r.day_block_id, list);
  }
  return map;
}

export async function getDay(date?: string) {
  const d = date ?? today();
  checkDate(d);
  if (d >= today() && d <= addDays(today(), 7)) await pg.raw("select public.pt_ensure_day(?, ?::date)", [ownerId(), d]);
  const blocks = await pg("day_blocks as b")
    .leftJoin("projects as p", "p.id", "b.project_id")
    .leftJoin("areas as a", "a.id", "b.area_id")
    .where({"b.user_id": ownerId(), "b.day": d})
    .orderBy("b.starts_at")
    .select(
      "b.id",
      "b.title",
      "b.kind",
      "p.key_prefix as project",
      "a.name as area",
      "b.starts_at",
      "b.minutes",
      "b.status",
      "b.minutes_done",
      "b.note",
      "b.check_in",
      "b.schedule_block_id",
    );
  const cards = await blockCards(blocks.map((b) => b.id));
  return {
    date: d,
    today: today(),
    blocks: blocks.map((b) => ({
      id: b.id,
      title: b.title,
      kind: b.kind,
      project: b.project,
      area: b.area,
      starts: localTime(b.starts_at),
      ends: localTime(new Date(new Date(b.starts_at).getTime() + b.minutes * 60_000)),
      length: durationLabel(b.minutes),
      status: b.status,
      time_counted: b.minutes_done === null ? null : durationLabel(b.minutes_done),
      note: b.note || undefined,
      asks_check_in: b.check_in,
      from_usual_week: Boolean(b.schedule_block_id),
      cards: cards.get(b.id) ?? [],
    })),
  };
}

async function ownBlock(id: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ToolError(`"${id}" is not a block id. Use an id from get_day.`);
  const block = await pg("day_blocks")
    .where({id, user_id: ownerId()})
    .first("*", pg.raw("to_char(day, 'YYYY-MM-DD') as day_iso"));
  if (!block) throw new ToolError("No block with that id. Call get_day to see the day's blocks and their ids.");
  return block;
}

async function cardIds(keys: string[]) {
  const ids: string[] = [];
  for (const key of keys) {
    const {prefix, number} = parseKey(key);
    const card = await pg("cards as c")
      .join("projects as p", "p.id", "c.project_id")
      .where({"p.user_id": ownerId(), "p.key_prefix": prefix, "c.number": number})
      .first("c.id");
    if (!card) throw new ToolError(`No card ${prefix}-${number}.`);
    ids.push(card.id);
  }
  return ids;
}

export async function planBlock(args: {block_id: string; card_keys: string[]}) {
  const block = await ownBlock(args.block_id);
  if (!OPEN.includes(block.status))
    throw new ToolError(`That block is already ${block.status}; plan cards into a coming block.`);
  const ids = await cardIds(args.card_keys);
  const [{max}] = await pg("day_block_cards")
    .where("day_block_id", block.id)
    .max<{max: number | null}[]>("sort_order as max");
  await pg("day_block_cards")
    .insert(
      ids.map((card_id, i) => ({day_block_id: block.id, card_id, sort_order: (max ?? 0) + i + 1, added_by: "claude"})),
    )
    .onConflict(["day_block_id", "card_id"])
    .ignore();
  const day = await getDay(block.day_iso);
  return day.blocks.find((b) => b.id === block.id);
}

export async function addBlock(args: {date: string; title: string; start: string; minutes: number; project?: string}) {
  checkDate(args.date);
  checkTime(args.start);
  if (args.date < today() || args.date > addDays(today(), 7))
    throw new ToolError("Add blocks for today or the next 7 days.");
  let projectId: string | null = null;
  if (args.project) {
    const project = await pg("projects")
      .where({user_id: ownerId(), key_prefix: args.project.toUpperCase()})
      .first("id");
    if (!project) throw new ToolError(`No project with prefix ${args.project}.`);
    projectId = project.id;
  }
  const day = await getUserDay(ownerId());
  const {rows} = await pg.raw("select public.pt_block_start(?::date, ?::time, ?, ?) as at", [
    args.date,
    args.start,
    day.change,
    day.zone,
  ]);
  const [row] = await pg("day_blocks")
    .insert({
      user_id: ownerId(),
      day: args.date,
      title: args.title.slice(0, 60),
      kind: projectId ? "work" : "routine",
      project_id: projectId,
      starts_at: rows[0].at,
      minutes: args.minutes,
      edited: true,
    })
    .returning("id");
  return {
    added: row.id,
    date: args.date,
    starts: clockLabel(dayMinutes(args.start, day.change)),
    length: durationLabel(args.minutes),
  };
}

export async function moveBlock(args: {block_id: string; start?: string; minutes?: number}) {
  const block = await ownBlock(args.block_id);
  if (block.status !== "planned") throw new ToolError("Only a block that hasn't started can be moved.");
  if (!args.start && !args.minutes) throw new ToolError("Send a new start, a new length, or both.");
  const set: Record<string, unknown> = {edited: true};
  if (args.start) {
    checkTime(args.start);
    const day = await getUserDay(ownerId());
    const {rows} = await pg.raw("select public.pt_block_start(?::date, ?::time, ?, ?) as at", [
      block.day_iso,
      args.start,
      day.change,
      day.zone,
    ]);
    set.starts_at = rows[0].at;
  }
  if (args.minutes) set.minutes = args.minutes;
  await pg("day_blocks").where("id", block.id).update(set);
  return {
    moved: block.id,
    starts: args.start ? clockLabel(minutesOf(args.start)) : localTime(block.starts_at),
    length: durationLabel(args.minutes ?? block.minutes),
  };
}

export async function checkIn(args: {
  block_id: string;
  result: "done" | "partly" | "skipped";
  minutes?: number;
  finished_cards?: string[];
  note?: string;
}) {
  const block = await ownBlock(args.block_id);
  const finished = args.result === "skipped" ? [] : await cardIds(args.finished_cards ?? []);
  await pg.transaction(async (trx) => {
    if (finished.length) {
      await trx("cards").whereIn("id", finished).update({status: "done"});
      await trx("day_block_cards")
        .where("day_block_id", block.id)
        .whereIn("card_id", finished)
        .update({finished: true});
    }
    const minutes =
      args.result === "skipped"
        ? 0
        : (args.minutes ?? (args.result === "partly" ? partlyMinutes(block.minutes) : block.minutes));
    await trx("day_blocks")
      .where("id", block.id)
      .update({
        status: args.result,
        minutes_done: minutes,
        checked_in_at: trx.fn.now(),
        ...(args.note !== undefined ? {note: args.note} : {}),
      });
  });
  return {checked_in: block.id, result: args.result, finished_cards: args.finished_cards ?? []};
}

function weekdayMask(days: WeekdayName[]): number {
  return days.reduce((mask, d) => mask | (1 << WEEKDAY_NAMES.indexOf(d)), 0);
}

// A project by prefix and, when given, one of its areas by name, as ids for a usual-week block.
async function projectAndArea(project: string | null | undefined, area: string | null | undefined) {
  if (!project) {
    if (area) throw new ToolError("An area needs a project. Send the project too.");
    return {projectId: null, areaId: null};
  }
  const p = await getProject(project);
  const a = area ? await findArea(p.id, area) : null;
  return {projectId: p.id as string, areaId: (a?.id as string | undefined) ?? null};
}

async function shownUsualBlock(id: string) {
  const row = await usualBlocks().where("b.id", id).first();
  return publicUsualBlock(row);
}

export async function addUsualBlock(args: {
  title: string;
  days: WeekdayName[];
  start: string;
  minutes: number;
  project?: string;
  area?: string;
  reminder?: boolean;
  check_in?: boolean;
}) {
  checkTime(args.start);
  const {projectId, areaId} = await projectAndArea(args.project, args.area);
  const [row] = await pg("schedule_blocks")
    .insert({
      user_id: ownerId(),
      title: args.title.slice(0, 60),
      kind: projectId ? "work" : "routine",
      project_id: projectId,
      area_id: areaId,
      weekdays: weekdayMask(args.days),
      start_time: args.start,
      minutes: args.minutes,
      remind: args.reminder ?? true,
      check_in: args.check_in ?? true,
    })
    .returning("id");
  return {added: await shownUsualBlock(row.id)};
}

export async function changeUsualBlock(args: {
  id: string;
  title?: string;
  days?: WeekdayName[];
  start?: string;
  minutes?: number;
  project?: string | null;
  area?: string | null;
  reminder?: boolean;
  check_in?: boolean;
  paused?: boolean;
}) {
  if (!/^[0-9a-f-]{36}$/i.test(args.id))
    throw new ToolError(`"${args.id}" is not a usual-week block id. Use an id from get_schedule.`);
  const block = await pg("schedule_blocks").where({id: args.id, user_id: ownerId()}).first();
  if (!block) throw new ToolError("No usual-week block with that id. Call get_schedule to see the ids.");
  const set: Record<string, unknown> = {};
  if (args.title !== undefined) set.title = args.title.slice(0, 60);
  if (args.days !== undefined) set.weekdays = weekdayMask(args.days);
  if (args.start !== undefined) {
    checkTime(args.start);
    set.start_time = args.start;
  }
  if (args.minutes !== undefined) set.minutes = args.minutes;
  if (args.reminder !== undefined) set.remind = args.reminder;
  if (args.check_in !== undefined) set.check_in = args.check_in;
  if (args.paused !== undefined) set.paused = args.paused;
  if (args.project !== undefined || args.area !== undefined) {
    const project =
      args.project !== undefined
        ? args.project
        : block.project_id
          ? ((await pg("projects").where("id", block.project_id).first("key_prefix"))?.key_prefix ?? null)
          : null;
    const {projectId, areaId} = await projectAndArea(project, args.area ?? null);
    set.project_id = projectId;
    set.area_id = areaId;
    if (block.kind !== "claude") set.kind = projectId ? "work" : "routine";
  }
  if (Object.keys(set).length === 0) throw new ToolError("Send at least one thing to change.");
  await pg("schedule_blocks").where("id", block.id).update(set);
  return {changed: await shownUsualBlock(block.id)};
}

// Today's blocks in short form, for get_today.
export async function blocksToday() {
  const blocks = await pg("day_blocks")
    .where({user_id: ownerId(), day: today()})
    .orderBy("starts_at")
    .select("id", "title", "starts_at", "status");
  return blocks.map((b) => ({id: b.id, title: b.title, starts: localTime(b.starts_at), status: b.status}));
}
