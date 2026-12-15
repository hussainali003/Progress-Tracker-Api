import crypto from "node:crypto";

import type {Request, Response} from "express";

import {pushNotification} from "./push";

function sameSecret(given: unknown, expected: string | undefined): boolean {
  if (typeof given !== "string" || !expected) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Called by the Hasura event trigger `notification_created` on every insert into notifications.
 * It always answers 200 once the secret checks out, because a non-2xx makes Hasura retry and a
 * retry can't fix "quiet hours" or "no devices".
 */
export const pushHook = async (req: Request, res: Response) => {
  if (!sameSecret(req.headers["x-hook-secret"], process.env.HOOK_SECRET)) {
    res.status(401).json({message: "Bad hook secret"});
    return;
  }
  const id = req.body?.event?.data?.new?.id;
  if (typeof id !== "string") {
    res.status(400).json({message: "No notification id in the event"});
    return;
  }
  try {
    const result = await pushNotification(id);
    req.log.info({notification: id, result}, "push hook");
    res.status(200).json(result);
  } catch (err) {
    req.log.error({err, notification: id}, "push hook failed");
    res.status(500).json({message: "Push failed"});
  }
};

/**
 * cron-job.org calls this every 10 minutes, only to keep the free Render server awake. It must not query the
 * database: each query wakes Neon, and doing that every 10 minutes used up its compute hours.
 */
export const cronTick = (req: Request, res: Response) => {
  if (!sameSecret(req.query.key, process.env.CRON_SECRET)) {
    res.status(401).json({message: "Bad cron key"});
    return;
  }
  res.status(200).json({ok: true});
};

export const health = (_req: Request, res: Response) => {
  res.status(200).json({ok: true});
};
