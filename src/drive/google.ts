import crypto from "node:crypto";

import {pg} from "../config/db";

/**
 * Google Drive access for one user. Only the `drive.file` permission is requested: the app can reach the
 * files the user picks in Google's file picker and the files it creates itself, nothing else in their
 * Drive. Google's Drive and Picker APIs cost nothing, and the Google Cloud project has no billing account,
 * so there is no way for this to run up a bill.
 */
export const SCOPES = ["openid", "email", "https://www.googleapis.com/auth/drive.file"];

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const DRIVE = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3";

export class DriveError extends Error {}

export function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new DriveError(`Google Drive isn't set up on the server yet (${name} is missing).`);
  return value;
}

/** DRIVE_TOKEN_KEY is 32 random bytes in base64. */
function key(): Buffer {
  const buf = Buffer.from(env("DRIVE_TOKEN_KEY"), "base64");
  if (buf.length !== 32) throw new DriveError("DRIVE_TOKEN_KEY must be 32 bytes in base64.");
  return buf;
}

/** Refresh tokens are stored AES-256-GCM encrypted as iv.tag.ciphertext, so a database leak alone doesn't expose Drive. */
export function encrypt(text: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key(), iv);
  const data = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map((b) => b.toString("base64")).join(".");
}

export function decrypt(stored: string): string {
  const [iv, tag, data] = stored.split(".").map((p) => Buffer.from(p, "base64"));
  const decipher = crypto.createDecipheriv("aes-256-gcm", key(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}

export function authUrl(state: string): string {
  const params = new URLSearchParams({
    client_id: env("GOOGLE_CLIENT_ID"),
    redirect_uri: env("DRIVE_REDIRECT_URL"),
    response_type: "code",
    scope: SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
    state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
}

type TokenResponse = {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
  id_token?: string;
  error?: string;
};

async function tokenRequest(body: Record<string, string>): Promise<TokenResponse> {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: {"content-type": "application/x-www-form-urlencoded"},
    body: new URLSearchParams({
      client_id: env("GOOGLE_CLIENT_ID"),
      client_secret: env("GOOGLE_CLIENT_SECRET"),
      ...body,
    }),
  });
  const json = (await res.json()) as TokenResponse;
  if (!res.ok) json.error = json.error || `http ${res.status}`;
  return json;
}

/** Exchanges the code from Google's redirect and saves the connection. */
export async function connect(userId: number, code: string) {
  const tokens = await tokenRequest({code, grant_type: "authorization_code", redirect_uri: env("DRIVE_REDIRECT_URL")});
  if (tokens.error) throw new DriveError(`Google refused the sign-in (${tokens.error}).`);

  // The id_token came straight from Google over TLS in this response, so its payload can be read without verifying it again.
  let email = "";
  if (tokens.id_token) {
    const payload = JSON.parse(Buffer.from(tokens.id_token.split(".")[1], "base64url").toString("utf8"));
    email = typeof payload.email === "string" ? payload.email : "";
  }

  const existing = await pg("google_drive_connections").where("user_id", userId).first("refresh_token_enc");
  const refresh = tokens.refresh_token ? encrypt(tokens.refresh_token) : existing?.refresh_token_enc;
  if (!refresh)
    throw new DriveError(
      "Google didn't send a refresh token. Remove the app's access in your Google account and connect again.",
    );

  await pg("google_drive_connections")
    .insert({user_id: userId, google_email: email, refresh_token_enc: refresh, connected_at: pg.fn.now()})
    .onConflict("user_id")
    .merge(["google_email", "refresh_token_enc", "connected_at"]);
  cache.set(userId, {token: tokens.access_token, expires: Date.now() + (tokens.expires_in - 60) * 1000});
}

const cache = new Map<number, {token: string; expires: number}>();

/** A current access token for the user, refreshed when it is about to expire. */
export async function accessToken(userId: number): Promise<string> {
  const hit = cache.get(userId);
  if (hit && hit.expires > Date.now()) return hit.token;

  const row = await pg("google_drive_connections").where("user_id", userId).first("refresh_token_enc");
  if (!row)
    throw new DriveError("Google Drive isn't connected. Connect it on the website under Settings → Google Drive.");

  const tokens = await tokenRequest({refresh_token: decrypt(row.refresh_token_enc), grant_type: "refresh_token"});
  if (tokens.error === "invalid_grant") {
    // The user revoked access in Google, or (while the Google app is in Testing) the 7-day token expired.
    await pg("google_drive_connections").where("user_id", userId).delete();
    cache.delete(userId);
    throw new DriveError(
      "Google Drive access has expired or was removed. Connect it again on the website under Settings → Google Drive.",
    );
  }
  if (tokens.error) throw new DriveError(`Google Drive didn't answer (${tokens.error}). Try again in a minute.`);

  cache.set(userId, {token: tokens.access_token, expires: Date.now() + (tokens.expires_in - 60) * 1000});
  return tokens.access_token;
}

/** Revokes the refresh token at Google and removes the connection and the picked files list. */
export async function disconnect(userId: number) {
  const row = await pg("google_drive_connections").where("user_id", userId).first("refresh_token_enc");
  cache.delete(userId);
  if (row) {
    try {
      await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(decrypt(row.refresh_token_enc))}`, {
        method: "POST",
      });
    } catch {
      // Revoking is a courtesy; the token is unusable once the row is gone either way.
    }
  }
  await pg("google_drive_connections").where("user_id", userId).delete();
  await pg("drive_files").where("user_id", userId).delete();
}

export type DriveFile = {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime?: string;
  size?: string;
  webViewLink?: string;
  trashed?: boolean;
  parents?: string[];
};

const FIELDS = "id,name,mimeType,modifiedTime,size,webViewLink,trashed,parents";

async function call(userId: number, url: string, init: RequestInit = {}): Promise<Response> {
  const token = await accessToken(userId);
  const res = await fetch(url, {
    ...init,
    headers: {...(init.headers as Record<string, string>), authorization: `Bearer ${token}`},
  });
  if (res.status === 404)
    throw new DriveError(
      "Google Drive can't find that file any more, or the app lost access to it. Pick it again on the website.",
    );
  if (res.status === 403)
    throw new DriveError(
      "Google Drive refused access to that file. Pick it again on the website under Settings → Google Drive.",
    );
  if (!res.ok) throw new DriveError(`Google Drive answered ${res.status}. Try again in a minute.`);
  return res;
}

export async function metadata(userId: number, fileId: string): Promise<DriveFile> {
  const res = await call(userId, `${DRIVE}/files/${encodeURIComponent(fileId)}?fields=${FIELDS}`);
  return (await res.json()) as DriveFile;
}

export const GOOGLE_DOC = "application/vnd.google-apps.document";
export const FOLDER = "application/vnd.google-apps.folder";

/** Files inside a folder the user picked (Google grants the app the folder, and lists what it can reach in it). */
export async function children(userId: number, folderId: string): Promise<DriveFile[]> {
  const q = `'${folderId.replace(/'/g, "")}' in parents and trashed = false`;
  const res = await call(
    userId,
    `${DRIVE}/files?q=${encodeURIComponent(q)}&fields=files(${FIELDS})&pageSize=100&orderBy=name`,
  );
  return ((await res.json()) as {files: DriveFile[]}).files;
}

/** Text of a file: Google Docs are exported as Markdown, other files are downloaded as they are. */
export async function readText(userId: number, file: DriveFile): Promise<string> {
  if (file.mimeType === GOOGLE_DOC) {
    const res = await call(userId, `${DRIVE}/files/${encodeURIComponent(file.id)}/export?mimeType=text%2Fmarkdown`);
    return res.text();
  }
  if (file.mimeType.startsWith("application/vnd.google-apps.")) {
    throw new DriveError(
      `${file.name} is a Google ${file.mimeType.split(".").pop()}, which can't be read as text. Only Google Docs and text files can.`,
    );
  }
  const res = await call(userId, `${DRIVE}/files/${encodeURIComponent(file.id)}?alt=media`);
  return res.text();
}

/** Replaces a file's content in place. Drive keeps the old version in the file's version history. */
export async function writeText(userId: number, file: DriveFile, text: string): Promise<DriveFile> {
  if (file.mimeType.startsWith("application/vnd.google-apps.") && file.mimeType !== GOOGLE_DOC) {
    throw new DriveError(`${file.name} is not a Google Doc or a text file, so it can't be written as text.`);
  }
  // Sending Markdown to a Google Doc makes Drive convert it into the Doc, the same way an import does.
  const type = file.mimeType === GOOGLE_DOC ? "text/markdown" : file.mimeType || "text/plain";
  const res = await call(userId, `${UPLOAD}/files/${encodeURIComponent(file.id)}?uploadType=media&fields=${FIELDS}`, {
    method: "PATCH",
    headers: {"content-type": `${type}; charset=utf-8`},
    body: text,
  });
  return (await res.json()) as DriveFile;
}

/** Creates a file, as a Google Doc or as a plain Markdown file, optionally inside a picked folder. */
export async function createText(
  userId: number,
  args: {name: string; text: string; asGoogleDoc: boolean; folderId?: string},
): Promise<DriveFile> {
  const meta: Record<string, unknown> = {name: args.name, mimeType: args.asGoogleDoc ? GOOGLE_DOC : "text/markdown"};
  if (args.folderId) meta.parents = [args.folderId];
  const boundary = `pt${crypto.randomBytes(8).toString("hex")}`;
  const body = [
    `--${boundary}`,
    "content-type: application/json; charset=utf-8",
    "",
    JSON.stringify(meta),
    `--${boundary}`,
    "content-type: text/markdown; charset=utf-8",
    "",
    args.text,
    `--${boundary}--`,
    "",
  ].join("\r\n");
  const res = await call(userId, `${UPLOAD}/files?uploadType=multipart&fields=${FIELDS}`, {
    method: "POST",
    headers: {"content-type": `multipart/related; boundary=${boundary}`},
    body,
  });
  return (await res.json()) as DriveFile;
}
