import {pg} from "../config/db";
import {
  children,
  createText,
  DriveError,
  type DriveFile,
  FOLDER,
  GOOGLE_DOC,
  metadata,
  readText,
  writeText,
} from "../drive/google";
import {ownerId, ToolError} from "./board";

/**
 * Drive tools for MCP. Claude only ever sees the files and folders the owner picked on the website
 * (the `drive_files` table), the files inside picked folders, and files it created itself — the same
 * boundary Google's `drive.file` permission enforces on its side.
 */

const MAX_CHARS = 400_000;

async function guard<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof DriveError) throw new ToolError(err.message);
    throw err;
  }
}

function kind(mime: string) {
  if (mime === FOLDER) return "folder";
  if (mime === GOOGLE_DOC) return "google_doc";
  if (mime.startsWith("application/vnd.google-apps.")) return "other_google_file";
  return "file";
}

function shape(f: DriveFile) {
  return {
    id: f.id,
    name: f.name,
    type: kind(f.mimeType),
    modified: f.modifiedTime ?? null,
    link: f.webViewLink ?? null,
  };
}

async function picked() {
  return pg("drive_files").where("user_id", ownerId()).orderBy("name").select("file_id", "name", "mime_type");
}

export async function listDriveFiles() {
  return guard(async () => {
    const rows = await picked();
    if (rows.length === 0) {
      return {
        files: [],
        note: "No files picked yet. The owner picks story files on the website under Settings → Google Drive.",
      };
    }
    const files = [];
    for (const row of rows) {
      if (row.mime_type === FOLDER) {
        const inside = await children(ownerId(), row.file_id);
        files.push({id: row.file_id, name: row.name, type: "folder", files: inside.map(shape)});
      } else {
        files.push({id: row.file_id, name: row.name, type: kind(row.mime_type)});
      }
    }
    return {files};
  });
}

/** Finds a file Claude may touch, by Drive id or exact name, and returns its current metadata. */
async function resolve(ref: string): Promise<DriveFile> {
  const rows = await picked();
  const direct = rows.find((r) => r.file_id === ref) ?? rows.filter((r) => r.name === ref && r.mime_type !== FOLDER)[0];
  if (direct) return metadata(ownerId(), direct.file_id);

  const folders = rows.filter((r) => r.mime_type === FOLDER).map((r) => r.file_id);
  for (const folder of folders) {
    const match = (await children(ownerId(), folder)).find((f) => f.id === ref || f.name === ref);
    if (match) return match;
  }
  throw new ToolError(
    `"${ref}" isn't one of the picked Drive files. Call list_drive_files to see the ids and names you can use.`,
  );
}

export async function readDriveFile(ref: string) {
  return guard(async () => {
    const file = await resolve(ref);
    if (file.mimeType === FOLDER)
      throw new ToolError(`${file.name} is a folder. Call list_drive_files to see what's inside.`);
    const text = await readText(ownerId(), file);
    const truncated = text.length > MAX_CHARS;
    return {...shape(file), truncated, text: truncated ? text.slice(0, MAX_CHARS) : text};
  });
}

export async function updateDriveFile(ref: string, text: string) {
  return guard(async () => {
    const file = await resolve(ref);
    if (file.mimeType === FOLDER) throw new ToolError(`${file.name} is a folder, not a file.`);
    const saved = await writeText(ownerId(), file, text);
    return {...shape(saved), saved: true, note: "Drive keeps the previous version in the file's version history."};
  });
}

export async function createDriveFile(args: {name: string; text: string; folder?: string; google_doc?: boolean}) {
  return guard(async () => {
    let folderId: string | undefined;
    if (args.folder) {
      const rows = await picked();
      const folder = rows.find((r) => r.mime_type === FOLDER && (r.file_id === args.folder || r.name === args.folder));
      if (!folder)
        throw new ToolError(`"${args.folder}" isn't a picked folder. Call list_drive_files to see the folders.`);
      folderId = folder.file_id;
    }
    const asGoogleDoc = args.google_doc ?? true;
    const name = asGoogleDoc || /\.\w+$/.test(args.name) ? args.name : `${args.name}.md`;
    const file = await createText(ownerId(), {name, text: args.text, asGoogleDoc, folderId});
    await pg("drive_files")
      .insert({user_id: ownerId(), file_id: file.id, name: file.name, mime_type: file.mimeType})
      .onConflict(["user_id", "file_id"])
      .ignore();
    return shape(file);
  });
}
