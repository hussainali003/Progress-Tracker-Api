import type {Request, Response} from "express";

import jwt from "jsonwebtoken";

import {pg} from "../config/db";

/**
 * Notification buttons. Each button is a link signed with JWT_SECRET for one user, one block and one action, valid
 * for 18 hours, so the service worker can call it straight from the notification without the app or a login.
 * Every action is safe to repeat: answering a block that is already answered changes nothing.
 */
const PURPOSE = "block-action";
export const ACTIONS = ["done", "partly", "skip", "snooze", "prevdone"] as const;
type Action = (typeof ACTIONS)[number];

export function actionUrl(userId: number, blockId: string, action: string): string | null {
  const secret = process.env.JWT_SECRET;
  const base = process.env.API_PUBLIC_URL;
  if (!secret || !base || !ACTIONS.includes(action as Action)) return null;
  const token = jwt.sign({sub: String(userId), block: blockId, act: action, purpose: PURPOSE}, secret, {
    expiresIn: "18h",
  });
  return `${base.replace(/\/$/, "")}/hooks/block-action?t=${encodeURIComponent(token)}`;
}

// Half the planned time, on a quarter hour and at least 15 minutes, for "Partly".
export function partlyMinutes(minutes: number): number {
  return Math.max(15, Math.round(minutes / 2 / 15) * 15);
}

export async function applyAction(userId: number, blockId: string, action: Action) {
  const block = await pg("day_blocks").where({id: blockId, user_id: userId}).first();
  if (!block) return {ok: false, reason: "no such block"};
  const open = block.status === "planned" || block.status === "started";

  if (action === "snooze") {
    if (block.status !== "planned") return {ok: true, status: block.status};
    const from = Math.max(new Date(block.starts_at).getTime(), Date.now());
    await pg("day_blocks")
      .where("id", blockId)
      .update({starts_at: new Date(from + 15 * 60_000), edited: true});
    await pg("notifications")
      .where({day_block_id: blockId, kind: "block_start"})
      .whereNull("read_at")
      .update({read_at: pg.fn.now()});
    return {ok: true, status: "snoozed"};
  }
  if (!open) return {ok: true, status: block.status};

  const set =
    action === "skip"
      ? {status: "skipped", minutes_done: 0}
      : action === "partly"
        ? {status: "partly", minutes_done: partlyMinutes(block.minutes)}
        : {status: "done", minutes_done: block.minutes};
  await pg("day_blocks")
    .where("id", blockId)
    .update({...set, checked_in_at: pg.fn.now()});
  return {ok: true, status: set.status};
}

export const blockAction = async (req: Request, res: Response) => {
  const token = typeof req.query.t === "string" ? req.query.t : "";
  let claims: jwt.JwtPayload;
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET as string);
    if (typeof decoded === "string" || decoded.purpose !== PURPOSE) throw new Error("wrong purpose");
    claims = decoded;
  } catch {
    res.status(401).json({ok: false, message: "This button has expired. Open the app to check in."});
    return;
  }
  if (!ACTIONS.includes(claims.act)) {
    res.status(400).json({ok: false, message: "Unknown action"});
    return;
  }
  try {
    const result = await applyAction(Number(claims.sub), claims.block, claims.act);
    req.log.info({block: claims.block, act: claims.act, result}, "block action");
    res.status(result.ok ? 200 : 404).json(result);
  } catch (err) {
    req.log.error({err}, "block action failed");
    res.status(500).json({ok: false});
  }
};
