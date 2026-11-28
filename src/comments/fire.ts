/**
 * Starts Hussain's Claude routine ("Progress Tracker: answer card comments") through its API trigger,
 * so a comment gets a reply within minutes instead of waiting for the hourly schedule.
 *
 * Comments often arrive in bursts, so firing is batched: the first comment schedules one fire about
 * 45 seconds later, and later comments join it. After a fire there is a short cool-down. One routine
 * run answers up to five waiting cards, so a single fire covers the whole burst. The timer lives in
 * memory; if the server restarts before it fires, the hourly schedule still catches the comment.
 */
const BATCH_MS = 45 * 1000;
const COOLDOWN_MS = 3 * 60 * 1000;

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
