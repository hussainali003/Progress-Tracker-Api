import crypto from "node:crypto";

import type {Request, Response} from "express";

import {pg} from "../config/db";
import {scheduleFire, triggerConfigured} from "./fire";

function sameSecret(given: unknown, expected: string | undefined): boolean {
  if (typeof given !== "string" || !expected) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Called by the Hasura event trigger `comment_created` on every insert into card_comments. Only the
 * owner's own comments ("me") on boards of CLAUDE_TRIGGER_USER_ID start the routine, so Claude's
 * replies never trigger it again and other users' comments never use Hussain's subscription.
 */
export const commentHook = async (req: Request, res: Response) => {
  if (!sameSecret(req.headers["x-hook-secret"], process.env.HOOK_SECRET)) {
    res.status(401).json({message: "Bad hook secret"});
    return;
  }
  const comment = req.body?.event?.data?.new;
  if (!comment?.card_id) {
    res.status(400).json({message: "No comment in the event"});
    return;
  }
  if (comment.author !== "me") {
    res.status(200).json({status: "skipped", reason: "not the owner's comment"});
    return;
  }
  if (!triggerConfigured()) {
    res.status(200).json({status: "skipped", reason: "trigger not configured"});
    return;
  }
  try {
    const card = await pg("cards as c")
      .join("projects as p", "p.id", "c.project_id")
      .where("c.id", comment.card_id)
      .first("p.user_id", pg.raw("p.key_prefix || '-' || c.number as key"));
    if (!card || String(card.user_id) !== String(process.env.CLAUDE_TRIGGER_USER_ID)) {
      res.status(200).json({status: "skipped", reason: "not the routine owner's board"});
      return;
    }
    const at = scheduleFire(card.key, req.log);
    res.status(200).json({status: "queued", card: card.key, fire_at: at.toISOString()});
  } catch (err) {
    req.log.error({err}, "comment hook failed");
    res.status(500).json({message: "Comment hook failed"});
  }
};
