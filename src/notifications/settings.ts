import {pg} from "../config/db";

/**
 * Whether a person wants pushes at all. No pushes go out while they are asleep, which comes from day_settings (see
 * schedule/day.ts). The table's other switches and time columns are not read here.
 */
export type NotificationSettings = {
  push_enabled: boolean;
};

// Same defaults as the notification_settings table, for users who never opened the settings page.
const DEFAULTS: NotificationSettings = {
  push_enabled: true,
};

export async function getSettings(userId: number): Promise<NotificationSettings> {
  const row = await pg("notification_settings").where("user_id", userId).first("push_enabled");
  return row ? {...DEFAULTS, ...row} : DEFAULTS;
}
