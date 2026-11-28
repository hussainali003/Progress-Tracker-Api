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
    const body = (await res.text()).slice(0, 300);
    log.info({status: res.status, keys, body}, "claude routine fired");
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
