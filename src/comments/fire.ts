/**
 * Starts Hussain's Claude routine ("Progress Tracker: answer card comments") through its API trigger,
 * so a comment gets a reply as fast as possible.
 *
 * The first comment fires almost at once (a 3-second pause only absorbs a double submit). Comments that
 * arrive while a run is already going are collected into one more fire, no sooner than a minute after
 * the last one, so that run picks up everything the first run started too early to see. A burst of
 * comments therefore costs at most two runs, not one per comment. The timer lives in memory; if the
 * server restarts before it fires, the daily review still catches the comment.
 */
import {pg} from "../config/db";

const BATCH_MS = 3 * 1000;
const COOLDOWN_MS = 60 * 1000;

let timer: NodeJS.Timeout | null = null;
let lastFiredAt = 0;
const pendingKeys = new Set<string>();

type Logger = {info: (obj: object, msg: string) => void; error: (obj: object, msg: string) => void};

export function triggerConfigured(): boolean {
  return Boolean(process.env.CLAUDE_TRIGGER_URL && process.env.CLAUDE_TRIGGER_TOKEN);
}

async function fire(log: Logger) {
  timer = null;
  const keys = [...pendingKeys];
  pendingKeys.clear();
  lastFiredAt = Date.now();
  const url = process.env.CLAUDE_TRIGGER_URL as string;
  const headers: Record<string, string> = {
    authorization: `Bearer ${process.env.CLAUDE_TRIGGER_TOKEN}`,
    "anthropic-version": "2023-06-01",
    "content-type": "application/json",
  };
  if (process.env.CLAUDE_TRIGGER_BETA) headers["anthropic-beta"] = process.env.CLAUDE_TRIGGER_BETA;
  const text = `Hussain just commented on ${keys.join(", ")}. Answer the waiting comments now.`;
  try {
    const res = await fetch(url, {method: "POST", headers, body: JSON.stringify({text})});
    const raw = await res.text();
    log.info({status: res.status, keys, body: raw.slice(0, 300)}, "claude routine fired");
    if (res.ok) await saveSessionLink(raw, keys, log);
  } catch (err) {
    log.error({err, keys}, "claude routine fire failed");
  }
}

/** Queues a fire for this card; returns when the routine will be started. */
export function scheduleFire(cardKey: string, log: Logger): Date {
  pendingKeys.add(cardKey);
  if (!timer) {
    const at = Math.max(Date.now() + BATCH_MS, lastFiredAt + COOLDOWN_MS);
    timer = setTimeout(() => fire(log), at - Date.now());
    (timer as NodeJS.Timeout & {fireAt?: number}).fireAt = at;
  }
  return new Date((timer as NodeJS.Timeout & {fireAt?: number}).fireAt ?? Date.now());
}

/**
 * The fire response names the new Claude Code session ({claude_code_session_url}). Saving it on each
 * card lets the card panel offer "Open this conversation in Claude", where the owner can keep talking
 * to the same session.
 */
async function saveSessionLink(raw: string, keys: string[], log: Logger) {
  let url: unknown;
  try {
    url = JSON.parse(raw).claude_code_session_url;
  } catch {
    return;
  }
  if (typeof url !== "string" || !url.startsWith("https://claude.ai/")) return;
  const userId = Number(process.env.CLAUDE_TRIGGER_USER_ID);
  for (const key of keys) {
    const match = /^([A-Z]{2,8})-(\d+)$/.exec(key);
    if (!match) continue;
    await pg("cards")
      .whereIn("project_id", pg("projects").select("id").where({user_id: userId, key_prefix: match[1]}))
      .where("number", Number(match[2]))
      .update({claude_session_url: url})
      .catch((err) => log.error({err, key}, "saving the Claude session link failed"));
  }
}
