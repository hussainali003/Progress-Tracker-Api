import {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";
import {z} from "zod";

import {
  addComment,
  createArea,
  createCard,
  createProject,
  getBoard,
  getCard,
  getProjectBrief,
  getToday,
  getWaitingComments,
  listAreas,
  listProjects,
  STATUSES,
  sendNotification,
  setDailyNote,
  ToolError,
  updateCard,
} from "./board";
import {createDriveFile, listDriveFiles, readDriveFile, updateDriveFile} from "./drive";
import {getProgress, getSkills, recordScores} from "./progress";
import {
  addBlock,
  addUsualBlock,
  changeUsualBlock,
  checkIn,
  getDay,
  getSchedule,
  moveBlock,
  planBlock,
  WEEKDAY_NAMES,
} from "./schedule";

const DATE = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
  .describe(
    "A date as YYYY-MM-DD, in the owner's own day (their time zone; work after midnight counts until their day changes)",
  );
const KEY = z.string().describe("Card key such as STORY-12");
const PREFIX = z.string().describe("Project key prefix such as STORY");
const STATUS = z.enum(STATUSES).describe("later, todo, doing (in progress), review or done");
const OWNER = z.enum(["me", "claude"]).describe("me = the board's owner (the person who connected), claude = Claude");

/** Runs a tool body and turns its result or a ToolError into MCP content. */
async function run(fn: () => Promise<unknown>) {
  try {
    const result = await fn();
    return {content: [{type: "text" as const, text: JSON.stringify(result, null, 2)}]};
  } catch (err) {
    const message = err instanceof ToolError ? err.message : "Something went wrong on the server. Try again.";
    return {isError: true, content: [{type: "text" as const, text: message}]};
  }
}

const READ = {readOnlyHint: true, destructiveHint: false, openWorldHint: false};
const WRITE = {readOnlyHint: false, destructiveHint: false, openWorldHint: false};

/**
 * One MCP server per request (stateless Streamable HTTP). There are deliberately no delete tools:
 * Claude can create and change things, and the board's owner deletes in the app.
 */
export function buildServer() {
  const server = new McpServer({name: "progress-tracker", version: "1.0.0"});

  server.registerTool(
    "list_projects",
    {
      title: "List projects",
      description: "All of the board owner's projects with open, overdue, due-this-week and in-review counts.",
      annotations: {title: "List projects", ...READ},
    },
    () => run(listProjects),
  );

  server.registerTool(
    "get_project",
    {
      title: "Get project brief",
      description:
        "One project's brief for its Claude manager (what to do for this project and how), with its description, areas and weekly time goal. Read it before working on the project or answering comments on its cards, and follow it.",
      inputSchema: {project: PREFIX},
      annotations: {title: "Get project brief", ...READ},
    },
    ({project}) => run(() => getProjectBrief(project)),
  );

  server.registerTool(
    "get_today",
    {
      title: "Get today",
      description:
        "Across all non-archived projects: overdue cards, cards due today, cards in review, cards due in the next 7 days, and the keys of cards waiting for Claude's reply to a comment.",
      annotations: {title: "Get today", ...READ},
    },
    () => run(getToday),
  );

  server.registerTool(
    "get_waiting_comments",
    {
      title: "Get comments waiting for Claude",
      description:
        "Cards where the owner's newest comment hasn't been answered by Claude yet, oldest first, each with full details and comments, plus project_briefs: the brief of each card's project, to follow when answering. waiting_total says how many are waiting in all. Reply with add_comment; a card stops waiting once Claude has commented after the owner.",
      inputSchema: {limit: z.number().int().min(1).max(20).optional().describe("How many cards to return (default 5)")},
      annotations: {title: "Get comments waiting for Claude", ...READ},
    },
    ({limit}) => run(() => getWaitingComments(limit)),
  );

  server.registerTool(
    "get_board",
    {
      title: "Get board",
      description:
        "One project's cards grouped by column. Done shows only the last 14 days unless include_old_done is true or status includes done.",
      inputSchema: {
        project: PREFIX,
        status: z.array(STATUS).optional().describe("Only these columns"),
        owner: OWNER.optional(),
        area: z.string().optional().describe("Area name, e.g. Character"),
        due_before: DATE.optional().describe("Only cards due before this date"),
        include_old_done: z.boolean().optional(),
      },
      annotations: {title: "Get board", ...READ},
    },
    (args) => run(() => getBoard(args)),
  );

  server.registerTool(
    "get_card",
    {
      title: "Get card",
      description: "One card by key, with its details (markdown) and comment history.",
      inputSchema: {key: KEY},
      annotations: {title: "Get card", ...READ},
    },
    ({key}) => run(() => getCard(key)),
  );

  server.registerTool(
    "list_areas",
    {
      title: "List areas",
      description: "The areas (labels) inside a project.",
      inputSchema: {project: PREFIX},
      annotations: {title: "List areas", ...READ},
    },
    ({project}) => run(() => listAreas(project)),
  );

  server.registerTool(
    "create_project",
    {
      title: "Create project",
      description: "A new project with a 2 to 8 capital-letter prefix, an optional colour and areas.",
      inputSchema: {
        name: z.string().min(1).max(80),
        prefix: z
          .string()
          .regex(/^[A-Za-z]{2,8}$/, "2 to 8 letters")
          .describe("Key prefix, e.g. STORY"),
        color: z
          .string()
          .regex(/^#[0-9a-fA-F]{6}$/)
          .optional()
          .describe("Hex colour like #c9650f"),
        description: z.string().max(300).optional(),
        areas: z.array(z.string().min(1).max(40)).optional(),
      },
      annotations: {title: "Create project", ...WRITE},
    },
    (args) => run(() => createProject(args)),
  );

  server.registerTool(
    "create_area",
    {
      title: "Create area",
      description: "Add an area to a project. Does nothing if an area with that name already exists.",
      inputSchema: {project: PREFIX, name: z.string().min(1).max(40)},
      annotations: {title: "Create area", ...WRITE, idempotentHint: true},
    },
    ({project, name}) => run(() => createArea(project, name)),
  );

  server.registerTool(
    "create_card",
    {
      title: "Create card",
      description: "Create a card in a project. It is marked as created by Claude. Returns the new card with its key.",
      inputSchema: {
        project: PREFIX,
        title: z.string().min(1).max(200),
        details: z.string().optional().describe("Markdown"),
        area: z.string().optional().describe("Existing area name"),
        owner: OWNER.optional().describe("Defaults to me (the board's owner)"),
        status: STATUS.optional().describe("Defaults to todo"),
        due_date: DATE.optional(),
        file_ref: z.string().optional().describe("Related file, e.g. 02_Characters.md"),
      },
      annotations: {title: "Create card", ...WRITE},
    },
    (args) => run(() => createCard(args)),
  );

  server.registerTool(
    "update_card",
    {
      title: "Update card",
      description:
        "Change only the fields you send, by key. Send area or due_date as null to clear them. Moving to done sets the done date automatically.",
      inputSchema: {
        key: KEY,
        title: z.string().min(1).max(200).optional(),
        details: z.string().optional().describe("Markdown; replaces the whole details text"),
        status: STATUS.optional(),
        owner: OWNER.optional(),
        area: z.string().nullable().optional(),
        due_date: DATE.nullable().optional(),
        file_ref: z.string().optional(),
      },
      annotations: {title: "Update card", ...WRITE, idempotentHint: true},
    },
    (args) => run(() => updateCard(args)),
  );

  server.registerTool(
    "add_comment",
    {
      title: "Add comment",
      description: "Add a comment from Claude to a card's history.",
      inputSchema: {key: KEY, body: z.string().min(1)},
      annotations: {title: "Add comment", ...WRITE},
    },
    ({key, body}) => run(() => addComment(key, body)),
  );

  server.registerTool(
    "set_daily_note",
    {
      title: "Set daily note",
      description:
        "Write Claude's note for a day (default the owner's today). Without a project it is the note across all projects shown on the Today page. Replaces an existing note for that day.",
      inputSchema: {body: z.string().min(1).describe("Markdown"), date: DATE.optional(), project: PREFIX.optional()},
      annotations: {title: "Set daily note", ...WRITE, idempotentHint: true},
    },
    (args) => run(() => setDailyNote(args)),
  );

  server.registerTool(
    "send_notification",
    {
      title: "Send notification",
      description:
        "Send the board's owner a notification (inbox plus push to their devices, unless it's their quiet hours). With card_key, tapping it opens that card.",
      inputSchema: {title: z.string().min(1).max(120), body: z.string().optional(), card_key: KEY.optional()},
      annotations: {title: "Send notification", ...WRITE, openWorldHint: true},
    },
    (args) => run(() => sendNotification(args)),
  );

  const FILE = z.string().min(1).describe("A Drive file id from list_drive_files, or the file's exact name");
  const DRIVE = {openWorldHint: true};

  server.registerTool(
    "list_drive_files",
    {
      title: "List Google Drive story files",
      description:
        "The Google Drive files and folders the owner picked for Claude (folders include the files inside them). Only these, and files Claude created, can be read or written.",
      annotations: {title: "List Google Drive story files", ...READ, ...DRIVE},
    },
    () => run(listDriveFiles),
  );

  server.registerTool(
    "read_drive_file",
    {
      title: "Read Google Drive file",
      description: "The full text of a picked Drive file. Google Docs come back as Markdown.",
      inputSchema: {file: FILE},
      annotations: {title: "Read Google Drive file", ...READ, ...DRIVE},
    },
    ({file}) => run(() => readDriveFile(file)),
  );

  server.registerTool(
    "update_drive_file",
    {
      title: "Update Google Drive file",
      description:
        "Replace the whole text of a picked Drive file. Read it first and send back the complete new text, not just the changed part. For a Google Doc, send Markdown and Drive formats it. Drive keeps the old version in its version history.",
      inputSchema: {file: FILE, text: z.string().describe("The complete new content")},
      annotations: {title: "Update Google Drive file", ...WRITE, ...DRIVE, idempotentHint: true},
    },
    ({file, text}) => run(() => updateDriveFile(file, text)),
  );

  server.registerTool(
    "create_drive_file",
    {
      title: "Create Google Drive file",
      description:
        "Create a new file in the owner's Google Drive, optionally inside a picked folder. By default it is a Google Doc made from the Markdown you send; set google_doc false for a plain .md file.",
      inputSchema: {
        name: z.string().min(1).max(200),
        text: z.string().describe("Markdown"),
        folder: z.string().optional().describe("A picked folder's id or exact name"),
        google_doc: z.boolean().optional().describe("Default true"),
      },
      annotations: {title: "Create Google Drive file", ...WRITE, ...DRIVE},
    },
    (args) => run(() => createDriveFile(args)),
  );

  const BLOCK_ID = z.string().describe("A block id from get_day");

  server.registerTool(
    "get_schedule",
    {
      title: "Get schedule",
      description:
        "The owner's day (wake and sleep times, time zone, when their day changes) and their usual week of time blocks with their ids: what, which days, when, how long, and weekly time goals per project. Change the usual week with add_usual_block and change_usual_block.",
      annotations: {title: "Get schedule", ...READ},
    },
    () => run(getSchedule),
  );

  server.registerTool(
    "get_day",
    {
      title: "Get day",
      description:
        "One day's blocks (default today) with their ids, times in the owner's time zone, status (planned, started, done, partly, skipped, missed), time counted, check-in notes and the cards planned into each. Today and the next 7 days are made from the usual week first if needed.",
      inputSchema: {date: DATE.optional()},
      annotations: {title: "Get day", ...READ},
    },
    ({date}) => run(() => getDay(date)),
  );

  server.registerTool(
    "plan_block",
    {
      title: "Plan cards into a block",
      description:
        "Put cards into a coming block so the owner knows what to work on in it, for example the right cards for each block when planning the day. Cards they don't finish move to the next time the same block happens.",
      inputSchema: {block_id: BLOCK_ID, card_keys: z.array(KEY).min(1).max(10)},
      annotations: {title: "Plan cards into a block", ...WRITE, idempotentHint: true},
    },
    (args) => run(() => planBlock(args)),
  );

  server.registerTool(
    "add_block",
    {
      title: "Add a block for one day",
      description:
        "Add a one-off block to today or one of the next 7 days, for example an extra review slot. The usual week doesn't change.",
      inputSchema: {
        date: DATE,
        title: z.string().min(1).max(60),
        start: z.string().describe("Start time as HH:MM, 24-hour, in the owner's time zone"),
        minutes: z.number().int().min(15).max(720),
        project: PREFIX.optional(),
      },
      annotations: {title: "Add a block for one day", ...WRITE},
    },
    (args) => run(() => addBlock(args)),
  );

  server.registerTool(
    "move_block",
    {
      title: "Move a block",
      description: "Move a coming block to a new start time or change its length, for that day only.",
      inputSchema: {
        block_id: BLOCK_ID,
        start: z.string().optional().describe("New start as HH:MM, 24-hour"),
        minutes: z.number().int().min(15).max(720).optional(),
      },
      annotations: {title: "Move a block", ...WRITE, idempotentHint: true},
    },
    (args) => run(() => moveBlock(args)),
  );

  server.registerTool(
    "check_in",
    {
      title: "Check in a block",
      description:
        "Record how a block went when the owner tells you in chat: done, partly or skipped, optionally the minutes it really took, the card keys they finished (these move to Done) and a short note.",
      inputSchema: {
        block_id: BLOCK_ID,
        result: z.enum(["done", "partly", "skipped"]),
        minutes: z.number().int().min(0).max(1440).optional(),
        finished_cards: z.array(KEY).optional(),
        note: z.string().max(1000).optional(),
      },
      annotations: {title: "Check in a block", ...WRITE, idempotentHint: true},
    },
    (args) => run(() => checkIn(args)),
  );

  const DAYS = z
    .array(z.enum(WEEKDAY_NAMES))
    .min(1)
    .max(7)
    .describe('Weekdays the block happens on, e.g. ["Mon", "Wed", "Fri"]; all seven for every day');
  const USUAL_ID = z.string().describe("A usual-week block id from get_schedule");

  server.registerTool(
    "add_usual_block",
    {
      title: "Add a usual-week block",
      description:
        "Add a block to the owner's usual week, from now on: the coming days get it at once. Only when the owner asked for it or agreed to a routine change; tell them what you added.",
      inputSchema: {
        title: z.string().min(1).max(60),
        days: DAYS,
        start: z.string().describe("Start time as HH:MM, 24-hour, in the owner's time zone"),
        minutes: z.number().int().min(15).max(720),
        project: PREFIX.optional().describe("Project key prefix; without one it's a routine block"),
        area: z.string().optional().describe("An area of that project"),
        reminder: z.boolean().optional().describe("Notify when it starts (default true)"),
        check_in: z.boolean().optional().describe('Ask "How did it go?" when it ends (default true)'),
      },
      annotations: {title: "Add a usual-week block", ...WRITE},
    },
    (args) => run(() => addUsualBlock(args)),
  );

  server.registerTool(
    "change_usual_block",
    {
      title: "Change a usual-week block",
      description:
        "Change a block of the owner's usual week from now on: title, days, start, length, project or area, reminder, check-in, or pause it (paused blocks stop appearing; unpause to bring it back). Coming days follow unless they were changed for that day only; past days stay as they were. Only when the owner asked for it or agreed to a routine change; tell them what changed.",
      inputSchema: {
        id: USUAL_ID,
        title: z.string().min(1).max(60).optional(),
        days: DAYS.optional(),
        start: z.string().optional().describe("New start as HH:MM, 24-hour"),
        minutes: z.number().int().min(15).max(720).optional(),
        project: PREFIX.nullable().optional().describe("New project prefix, or null to make it a routine block"),
        area: z.string().nullable().optional().describe("An area of the block's project, or null to clear it"),
        reminder: z.boolean().optional(),
        check_in: z.boolean().optional(),
        paused: z.boolean().optional(),
      },
      annotations: {title: "Change a usual-week block", ...WRITE, idempotentHint: true},
    },
    (args) => run(() => changeUsualBlock(args)),
  );

  server.registerTool(
    "record_scores",
    {
      title: "Record skill scores",
      description:
        "Save the owner's scores in one or more skills of a project, for example after a test or a class: each skill's score out of out_of (default 100). Use the same skill names every time so progress shows as one line per skill. Returns each skill's previous score and the change.",
      inputSchema: {
        project: PREFIX,
        scores: z
          .array(
            z.object({
              skill: z.string().min(1).max(80).describe('e.g. "Grammar: tenses"'),
              score: z.number().min(0),
              out_of: z.number().positive().optional().describe("Default 100"),
            }),
          )
          .min(1)
          .max(20),
        date: DATE.optional().describe("The day of the test (default today)"),
        card_key: KEY.optional().describe("The test or class card"),
        note: z.string().max(500).optional(),
      },
      annotations: {title: "Record skill scores", ...WRITE},
    },
    (args) => run(() => recordScores(args)),
  );

  server.registerTool(
    "get_skills",
    {
      title: "Get skills",
      description:
        "Every skill the owner has been scored in (one project, or all), with the latest, first and best score as percents, the change over the last 7 and 30 days, how often it was tested, and its recent history.",
      inputSchema: {
        project: PREFIX.optional(),
        since: DATE.optional().describe("Only show history from this day (the summary still uses everything)"),
      },
      annotations: {title: "Get skills", ...READ},
    },
    (args) => run(() => getSkills(args)),
  );

  server.registerTool(
    "get_progress",
    {
      title: "Get progress",
      description:
        "A summary of any stretch of days (default the last 7, at most 92), for weekly and monthly reviews: per project the time against its weekly goal, blocks kept and cards done; routines kept (like a daily walk); how each skill's score moved; and blocks kept per day.",
      inputSchema: {from: DATE.optional(), to: DATE.optional().describe("Default today")},
      annotations: {title: "Get progress", ...READ},
    },
    (args) => run(() => getProgress(args)),
  );

  return server;
}
