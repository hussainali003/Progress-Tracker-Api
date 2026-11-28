import {pg} from "../config/db";

/**
 * Which notifications a person wants. Their times come from day_settings (see schedule/day.ts): the morning plan
 * at wake time, the night recap half an hour before sleep, and no pushes while asleep. The old morning_time,
 * evening_time and quiet hour columns are no longer read.
 */
export type NotificationSettings = {
  push_enabled: boolean;
  morning_plan: boolean;
  night_recap: boolean;
  block_reminders: boolean;
  check_ins: boolean;
};

// Same defaults as the notification_settings table, for users who never opened the settings page.
const DEFAULTS: NotificationSettings = {
  push_enabled: true,
  morning_plan: true,
  night_recap: true,
  block_reminders: true,
  check_ins: true,
};

export async function getSettings(userId: number): Promise<NotificationSettings> {
  const row = await pg("notification_settings")
    .where("user_id", userId)
    .first("push_enabled", "morning_plan", "night_recap", "block_reminders", "check_ins");
  return row ? {...DEFAULTS, ...row} : DEFAULTS;
}
