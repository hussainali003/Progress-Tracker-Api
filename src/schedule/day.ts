import {DateTime} from "luxon";

import {pg} from "../config/db";

/**
 * Each person's day, read from day_settings through the database's own pt_settings (so the backend and the
 * database agree on the rules): their time zone, when their day changes (an hour after their latest usual sleep,
 * never before midnight), and their wake and sleep times, optionally different at weekends.
 */
export type UserDay = {
  userId: number;
  zone: string;
  change: number;
  wake: string;
  sleep: string;
  weekendWake: string | null;
  weekendSleep: string | null;
};

const DAY = 1440;

export async function getUserDay(userId: number): Promise<UserDay> {
  const {rows} = await pg.raw(
    `select time_zone, day_change, to_char(wake_time, 'HH24:MI') as wake, to_char(sleep_time, 'HH24:MI') as sleep,
            to_char(weekend_wake_time, 'HH24:MI') as weekend_wake, to_char(weekend_sleep_time, 'HH24:MI') as weekend_sleep
       from public.pt_settings(?)`,
    [userId],
  );
  const r = rows[0];
  return {
    userId,
    zone: r.time_zone,
    change: Number(r.day_change),
    wake: r.wake,
    sleep: r.sleep,
    weekendWake: r.weekend_wake,
    weekendSleep: r.weekend_sleep,
  };
}

export function minutesOf(time: string): number {
  const [h, m] = time.split(":");
  return Number(h) * 60 + Number(m);
}

// Where a clock time falls in a day counted from that day's midnight: 01:00 is 1500 when the day changes at 4 am.
export function dayMinutes(time: string, change: number): number {
  const m = minutesOf(time);
  return m < change ? m + DAY : m;
}

// The day a moment belongs to for this person, as YYYY-MM-DD.
export function logicalDay(day: UserDay, now: DateTime = DateTime.now()): string {
  return now.setZone(day.zone).minus({minutes: day.change}).toISODate() as string;
}

// Minutes since the midnight that starts the person's current day (past 1440 after midnight for a night owl).
export function minutesIntoDay(day: UserDay, now: DateTime = DateTime.now()): number {
  const midnight = DateTime.fromISO(logicalDay(day, now), {zone: day.zone});
  return Math.floor(now.diff(midnight, "minutes").minutes);
}

// The wake and sleep times that apply on a day: the weekend pair on Saturday and Sunday when there is one.
export function pairFor(day: UserDay, iso: string): {wake: string; sleep: string} {
  const weekday = DateTime.fromISO(iso).weekday;
  if (weekday >= 6 && day.weekendWake && day.weekendSleep) return {wake: day.weekendWake, sleep: day.weekendSleep};
  return {wake: day.wake, sleep: day.sleep};
}

// Asleep means between the usual sleep and wake times of the current day: no pushes then, except ones that ask for it.
export function isAsleep(day: UserDay, now: DateTime = DateTime.now()): boolean {
  const {wake, sleep} = pairFor(day, logicalDay(day, now));
  const into = minutesIntoDay(day, now);
  const sleepAt = dayMinutes(sleep, day.change);
  const wakeAt = dayMinutes(wake, day.change);
  return into >= sleepAt || into < wakeAt;
}

// "11:00 am", or "11 am" when short and on the hour.
export function clockLabel(minutes: number, short = false): string {
  const m = ((Math.round(minutes) % DAY) + DAY) % DAY;
  const hour = Math.floor(m / 60);
  const minute = m % 60;
  const suffix = hour < 12 ? "am" : "pm";
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  if (short && minute === 0) return `${h12} ${suffix}`;
  return `${h12}:${String(minute).padStart(2, "0")} ${suffix}`;
}

export function timeIn(day: UserDay, at: Date | string): string {
  const t = DateTime.fromJSDate(new Date(at)).setZone(day.zone);
  return clockLabel(t.hour * 60 + t.minute);
}

// "2h 30m", "45m".
export function durationLabel(minutes: number): string {
  const total = Math.max(0, Math.round(minutes));
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (h && m) return `${h}h ${m}m`;
  if (h) return `${h}h`;
  return `${m}m`;
}
