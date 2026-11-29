import {DateTime} from "luxon";

import {pg} from "../config/db";
import {durationLabel} from "../schedule/day";
import {addDays, findCard, getProject, ownerId, ToolError, today} from "./board";
import {checkDate} from "./schedule";

/**
 * Progress tools for MCP: skill scores (recorded after a test or class, read back over time) and a summary of any
 * stretch of days (time against weekly goals, blocks kept, routines, cards done and how scores moved), so a teacher
 * routine can see a week or a month in one call. Scores are stored as `score` out of `out_of`; everything shown is
 * also given as a percent so different scales compare.
 */

const KEPT = ["done", "partly"];
const OPEN = ["planned", "started"];

type ScoreRow = {
  project: string;
  project_name: string;
  skill: string;
  score: string;
  out_of: string;
  day: string;
  created_at: Date;
};

function percent(score: number | string, outOf: number | string): number {
  return Math.round((Number(score) / Number(outOf)) * 100);
}

function scoreLabel(score: number | string, outOf: number | string): string {
  return `${Number(score)}/${Number(outOf)}`;
}

function scoreQuery() {
  return pg("skill_scores as s")
    .join("projects as p", "p.id", "s.project_id")
    .where("s.user_id", ownerId())
    .orderBy([{column: "s.day"}, {column: "s.created_at"}])
    .select<ScoreRow[]>(
      "p.key_prefix as project",
      "p.name as project_name",
      "s.skill",
      "s.score",
      "s.out_of",
      pg.raw("to_char(s.day, 'YYYY-MM-DD') as day"),
      "s.created_at",
    );
}

export async function recordScores(args: {
  project: string;
  scores: {skill: string; score: number; out_of?: number}[];
  date?: string;
  card_key?: string;
  note?: string;
}) {
  const project = await getProject(args.project);
  const day = args.date ?? today();
  checkDate(day);
  if (day > today()) throw new ToolError("Scores can't be in the future.");
  if (day < addDays(today(), -60)) throw new ToolError("Record scores from the last 60 days only.");
  let cardId: string | null = null;
  if (args.card_key) cardId = (await findCard(args.card_key)).id;
  for (const s of args.scores) {
    const outOf = s.out_of ?? 100;
    if (s.score > outOf) throw new ToolError(`"${s.skill}": ${s.score} is more than ${outOf}.`);
  }

  // Reuse an existing skill's spelling when only the case differs, so one skill doesn't split into two lines.
  const known: string[] = await pg("skill_scores").where("project_id", project.id).distinct().pluck("skill");
  const spelling = (name: string) => known.find((k) => k.toLowerCase() === name.trim().toLowerCase()) ?? name.trim();

  const saved = [];
  for (const s of args.scores) {
    const skill = spelling(s.skill);
    const outOf = s.out_of ?? 100;
    const before = await pg("skill_scores")
      .where({project_id: project.id, skill})
      .where("day", "<=", day)
      .orderBy([
        {column: "day", order: "desc"},
        {column: "created_at", order: "desc"},
      ])
      .first("score", "out_of", pg.raw("to_char(day, 'YYYY-MM-DD') as day"));
    await pg("skill_scores").insert({
      user_id: ownerId(),
      project_id: project.id,
      skill,
      score: s.score,
      out_of: outOf,
      day,
      card_id: cardId,
      note: (args.note ?? "").slice(0, 500),
      created_by: "claude",
    });
    const now = percent(s.score, outOf);
    const previous = before ? {percent: percent(before.score, before.out_of), date: before.day} : null;
    saved.push({
      skill,
      score: scoreLabel(s.score, outOf),
      percent: now,
      previous,
      change: previous ? now - previous.percent : null,
    });
  }
  return {project: project.key_prefix, date: day, card: args.card_key ?? null, saved};
}

// The newest score on or before a date, as a percent.
function asOf(rows: ScoreRow[], date: string): number | null {
  let found: number | null = null;
  for (const r of rows) if (r.day <= date) found = percent(r.score, r.out_of);
  return found;
}

export async function getSkills(args: {project?: string; since?: string}) {
  if (args.since) checkDate(args.since);
  const query = scoreQuery();
  if (args.project) query.where("s.project_id", (await getProject(args.project)).id);
  const rows = await query;
  const t = today();
  const bySkill = new Map<string, ScoreRow[]>();
  for (const r of rows) {
    const id = `${r.project}\u0000${r.skill}`;
    bySkill.set(id, [...(bySkill.get(id) ?? []), r]);
  }
  const projects = new Map<string, {project: string; name: string; skills: unknown[]}>();
  for (const list of bySkill.values()) {
    const first = list[0];
    const last = list[list.length - 1];
    const latest = percent(last.score, last.out_of);
    const weekAgo = asOf(list, addDays(t, -7));
    const monthAgo = asOf(list, addDays(t, -30));
    const shown = args.since ? list.filter((r) => r.day >= (args.since as string)) : list;
    const entry = projects.get(first.project) ?? {project: first.project, name: first.project_name, skills: []};
    entry.skills.push({
      skill: first.skill,
      latest: {score: scoreLabel(last.score, last.out_of), percent: latest, date: last.day},
      first: {percent: percent(first.score, first.out_of), date: first.day},
      best: Math.max(...list.map((r) => percent(r.score, r.out_of))),
      change_7_days: weekAgo === null ? null : latest - weekAgo,
      change_30_days: monthAgo === null ? null : latest - monthAgo,
      times_tested: list.length,
      history: shown.slice(-20).map((r) => ({date: r.day, percent: percent(r.score, r.out_of)})),
    });
    projects.set(first.project, entry);
  }
  return {today: t, projects: [...projects.values()]};
}

export async function getProgress(args: {from?: string; to?: string}) {
  const t = today();
  const to = args.to ?? t;
  const from = args.from ?? addDays(to, -6);
  checkDate(from);
  checkDate(to);
  if (from > to) throw new ToolError("from must be on or before to.");
  const days = DateTime.fromISO(to).diff(DateTime.fromISO(from), "days").days + 1;
  if (days > 92) throw new ToolError("Ask for at most 92 days at a time.");
  const last = to < t ? to : t;
  const now = Date.now();

  const blocks = await pg("day_blocks")
    .where("user_id", ownerId())
    .whereBetween("day", [from, last])
    .select(
      pg.raw("to_char(day, 'YYYY-MM-DD') as day"),
      "title",
      "kind",
      "project_id",
      "starts_at",
      "minutes",
      "status",
      "minutes_done",
      "check_in",
    );
  const projects = await pg("projects")
    .where("user_id", ownerId())
    .select("id", "key_prefix", "name", "weekly_goal_minutes");
  const done = await pg("cards as c")
    .join("projects as p", "p.id", "c.project_id")
    .where("p.user_id", ownerId())
    .whereBetween("c.done_on", [from, to])
    .groupBy("c.project_id")
    .select("c.project_id", pg.raw("count(*)::int as n"));
  const scores = await scoreQuery().whereBetween("s.day", [from, to]);

  // Same rule as the website: a block counts once it has an answer, was missed, or ended without one.
  const counted = (b: (typeof blocks)[number]) =>
    b.check_in && (!OPEN.includes(b.status) || new Date(b.starts_at).getTime() + b.minutes * 60_000 <= now);

  const perProject = new Map<string, {minutes: number; kept: number; counted: number}>();
  const perRoutine = new Map<string, {minutes: number; kept: number; counted: number}>();
  const perDay = new Map<string, {kept: number; counted: number}>();
  for (const b of blocks) {
    const isKept = KEPT.includes(b.status);
    const row = b.project_id
      ? (perProject.get(b.project_id) ?? {minutes: 0, kept: 0, counted: 0})
      : (perRoutine.get(b.title) ?? {minutes: 0, kept: 0, counted: 0});
    if (isKept && b.kind !== "claude") row.minutes += b.minutes_done ?? 0;
    if (counted(b)) {
      row.counted += 1;
      if (isKept) row.kept += 1;
      const d = perDay.get(b.day) ?? {kept: 0, counted: 0};
      d.counted += 1;
      if (isKept) d.kept += 1;
      perDay.set(b.day, d);
    }
    if (b.project_id) perProject.set(b.project_id, row);
    else perRoutine.set(b.title, row);
  }

  const doneBy = new Map(done.map((d) => [d.project_id, d.n as number]));
  const projectRows = projects
    .filter((p) => perProject.has(p.id) || doneBy.has(p.id) || p.weekly_goal_minutes)
    .map((p) => {
      const row = perProject.get(p.id) ?? {minutes: 0, kept: 0, counted: 0};
      const goal = p.weekly_goal_minutes ? Math.round((p.weekly_goal_minutes * days) / 7) : null;
      return {
        project: p.key_prefix,
        name: p.name,
        time: durationLabel(row.minutes),
        minutes: row.minutes,
        goal_minutes: goal,
        goal_share: goal ? Math.round((row.minutes / goal) * 100) : null,
        blocks_kept: `${row.kept} of ${row.counted}`,
        cards_done: doneBy.get(p.id) ?? 0,
      };
    });

  const bySkill = new Map<string, ScoreRow[]>();
  for (const r of scores) {
    const id = `${r.project}\u0000${r.skill}`;
    bySkill.set(id, [...(bySkill.get(id) ?? []), r]);
  }
  const skillRows = [...bySkill.values()].map((list) => {
    const a = list[0];
    const b = list[list.length - 1];
    const start = percent(a.score, a.out_of);
    const end = percent(b.score, b.out_of);
    return {project: a.project, skill: a.skill, first: start, last: end, change: end - start, times: list.length};
  });

  const keptAll = [...perDay.values()].reduce((n, d) => n + d.kept, 0);
  const countedAll = [...perDay.values()].reduce((n, d) => n + d.counted, 0);
  return {
    from,
    to,
    days,
    today: t,
    blocks_kept: `${keptAll} of ${countedAll}`,
    blocks_kept_share: countedAll ? Math.round((keptAll / countedAll) * 100) : null,
    projects: projectRows,
    routines: [...perRoutine.entries()]
      .filter(([, r]) => r.counted > 0)
      .map(([title, r]) => ({title, kept: `${r.kept} of ${r.counted}`, time: durationLabel(r.minutes)})),
    skills: skillRows,
    each_day: [...perDay.entries()]
      .sort(([x], [y]) => x.localeCompare(y))
      .map(([date, d]) => ({date, kept: `${d.kept} of ${d.counted}`})),
  };
}
