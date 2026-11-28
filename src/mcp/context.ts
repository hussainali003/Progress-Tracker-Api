import {AsyncLocalStorage} from "node:async_hooks";
import crypto from "node:crypto";

import {pg} from "../config/db";

/**
 * Whose board an MCP request works on, and that person's day. `/mcp` resolves the bearer token to a user, reads
 * their time zone and day change, and runs the whole request inside `requestUser.run(…)`, so every query in board.ts
 * and schedule.ts reads the same user and the same "today" without passing them through each tool.
 */
export type RequestUser = {id: number; zone: string; change: number};
export const requestUser = new AsyncLocalStorage<RequestUser>();

export function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

/** The user a personal connector token belongs to, or null. Tokens are stored only as SHA-256 hashes. */
export async function userForToken(token: string): Promise<number | null> {
  if (!token) return null;
  const row = await pg("mcp_tokens").where("token_hash", hashToken(token)).first("id", "user_id", "last_used_at");
  if (!row) return null;

  // Recording every request would be a write per tool call, so last_used_at is only refreshed every few minutes.
  const stale = !row.last_used_at || Date.now() - new Date(row.last_used_at).getTime() > 5 * 60 * 1000;
  if (stale) {
    pg("mcp_tokens")
      .where("id", row.id)
      .update({last_used_at: pg.fn.now()})
      .catch(() => {});
  }
  return row.user_id;
}
