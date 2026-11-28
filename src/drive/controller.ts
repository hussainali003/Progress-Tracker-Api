import type {Request, Response} from "express";

import jwt from "jsonwebtoken";

import {accessToken, authUrl, connect, DriveError, disconnect, env} from "./google";

const STATE_PURPOSE = "drive-connect";

function frontend(status: string) {
  return `${process.env.FRONTEND_URL ?? "http://localhost:5173"}/settings/drive?drive=${status}`;
}

function fail(res: Response, err: unknown) {
  const message = err instanceof DriveError ? err.message : "Something went wrong talking to Google Drive.";
  if (!(err instanceof DriveError)) console.error("drive error", err);
  return res.status(err instanceof DriveError ? 400 : 500).json({message});
}

/**
 * The Google sign-in link for the signed-in user. Google sends the browser back to /drive/callback
 * without our JWT, so the user id travels in `state`, signed and valid for 10 minutes, which also
 * stops someone else's sign-in being attached to this account.
 */
export async function connectUrl(req: Request, res: Response) {
  try {
    const state = jwt.sign({sub: req.user?.id, purpose: STATE_PURPOSE}, env("JWT_SECRET"), {expiresIn: "10m"});
    return res.json({url: authUrl(state)});
  } catch (err) {
    return fail(res, err);
  }
}

export async function callback(req: Request, res: Response) {
  const {code, state, error} = req.query as Record<string, string | undefined>;
  if (error || !code || !state) return res.redirect(frontend(error === "access_denied" ? "cancelled" : "error"));
  try {
    const decoded = jwt.verify(state, env("JWT_SECRET"));
    if (typeof decoded === "string" || decoded.purpose !== STATE_PURPOSE || !decoded.sub)
      throw new DriveError("bad state");
    await connect(Number(decoded.sub), code);
    return res.redirect(frontend("connected"));
  } catch (err) {
    console.error("drive connect failed", err instanceof Error ? err.message : err);
    return res.redirect(frontend("error"));
  }
}

/** What the website needs to open Google's file picker: a short-lived access token plus the public client id, API key and project number. */
export async function pickerToken(req: Request, res: Response) {
  try {
    return res.json({
      accessToken: await accessToken(Number(req.user?.id)),
      clientId: env("GOOGLE_CLIENT_ID"),
      apiKey: env("GOOGLE_API_KEY"),
      appId: env("GOOGLE_APP_ID"),
    });
  } catch (err) {
    return fail(res, err);
  }
}

export async function disconnectDrive(req: Request, res: Response) {
  try {
    await disconnect(Number(req.user?.id));
    return res.json({ok: true});
  } catch (err) {
    return fail(res, err);
  }
}
