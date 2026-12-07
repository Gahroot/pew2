/**
 * The routine meeting review by voice: DAVE's own records only, nothing here
 * starts work.
 *
 *  - `review_meeting_items` reads `GET /api/meetings/items?caller=pew` (DAVE
 *    then omits `quote` and `statusNote`, the fields that can hold verbatim
 *    meeting words) and says what needs a look: tentative items to firm up,
 *    and items DAVE thinks "look done". Only DAVE's own wording of each item,
 *    cleaned (`speakable`, emails and links dropped), never transcripts.
 *  - `confirm_meeting_item` makes a tentative item firm
 *    (`POST /api/meetings/items/:id/strength?caller=pew`) after a spoken yes.
 *  - `update_meeting_item_status` (`POST …/status?caller=pew`): done, dropped
 *    and confirm (accepting "looks done") close a promise, so each needs its
 *    own spoken yes and single-use token. A promise is never closed
 *    automatically; open and not_yet only reopen, and need none.
 *  - `sync_meetings` (`POST /api/meetings/sync`) only fetches new meetings.
 */
import { z } from "zod";
import { speakable, type ConfirmationTokens } from "./safety.js";
import type { DaveClient } from "./dave.js";
import type { ToolResult } from "./taskTools.js";

export const MEETING_TOOL_NAMES = [
  "review_meeting_items",
  "confirm_meeting_item",
  "update_meeting_item_status",
  "sync_meetings",
] as const;

const ITEMS_PATH = "/api/meetings/items?caller=pew";
const ITEM_ID = /^mi-[a-f0-9]{24}$/;
export const itemPath = (id: string, what: "status" | "strength") =>
  `/api/meetings/items/${id}/${what}?caller=pew`;

const nstr = z.string().nullish();
/** Only what the review speaks: unknown keys (any quote a DAVE build still sent) are stripped. */
const Item = z.object({
  id: z.string(),
  kind: nstr,
  text: z.string().default(""),
  status: nstr,
  suggestedStatus: nstr,
  strength: nstr,
  strengthSource: nstr,
  projectName: nstr,
  meetingTitle: nstr,
  dueDate: nstr,
});
type Item = z.output<typeof Item>;
const ItemsSchema = z.object({
  promises: z.array(Item).default([]),
  asks: z.array(Item).default([]),
});
const SyncSchema = z.object({}).passthrough();

const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
const URL_TEXT = /\b(?:https?|ftp):\/\/\S+|\bwww\.\S+/gi;
const clean = (text: string | null | undefined, max = 140) =>
  text ? speakable(text.replace(EMAIL, "someone").replace(URL_TEXT, "a link"), max) : "";

const STRING = (description: string) => ({ type: "string", description });
const CONFIRM = {
  confirmToken: STRING("The confirmToken from the first call. Never invent one."),
  userConfirmed: {
    type: "boolean",
    description: "True only after the user said yes to the question in this call.",
  },
};

export const MEETING_TOOLS = [
  {
    type: "function",
    name: "review_meeting_items",
    description:
      "The routine meeting review in DAVE: tentative promises and asks to confirm or drop, and items DAVE thinks look done. Only when the user asks ('review my meetings', 'what needs reviewing'). Read a few, one at a time, and ask about each.",
    parameters: {
      type: "object",
      properties: { project: STRING("Spoken project name, to review just one.") },
      required: [],
    },
  },
  {
    type: "function",
    name: "confirm_meeting_item",
    description:
      "Mark a tentative meeting item as a firm promise in DAVE. Call once to get a confirmToken and question, ask it, and call again with the token and userConfirmed true only after a yes.",
    parameters: {
      type: "object",
      properties: { itemId: STRING("The itemId from review_meeting_items."), ...CONFIRM },
      required: ["itemId"],
    },
  },
  {
    type: "function",
    name: "update_meeting_item_status",
    description:
      "Change a meeting item's status in DAVE. done, dropped and confirm (accept DAVE's 'looks done') close it and need a confirmToken and an explicit yes; open and not_yet (reject 'looks done') reopen it. Never close a promise the user didn't say to close.",
    parameters: {
      type: "object",
      properties: {
        itemId: STRING("The itemId from review_meeting_items."),
        status: {
          type: "string",
          description: "done, dropped, confirm, not_yet or open",
          enum: ["done", "dropped", "confirm", "not_yet", "open"],
        },
        ...CONFIRM,
      },
      required: ["itemId", "status"],
    },
  },
  {
    type: "function",
    name: "sync_meetings",
    description:
      "Ask DAVE to fetch new meetings now. It only fetches; nothing is changed or started. Then offer review_meeting_items in a minute.",
    parameters: { type: "object", properties: {}, required: [] },
  },
] as const;

export interface MeetingToolContext {
  client: DaveClient;
  confirm: ConfirmationTokens;
}

const good = (output: unknown): ToolResult => ({ ok: true, output });
const fail = (error: string): ToolResult => ({ ok: false, output: { error }, error });
const unavailable = (say: string): ToolResult => good({ available: false, say });

function arg(args: Record<string, unknown>, key: string, max: number): string | undefined {
  const value = args[key];
  return typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined;
}

const kindWord = (i: Item) => (i.kind === "commitment" ? "promise" : "ask");

function view(i: Item) {
  return {
    itemId: i.id,
    kind: kindWord(i),
    text: clean(i.text),
    ...(i.projectName ? { project: clean(i.projectName, 60) } : null),
    ...(i.meetingTitle ? { meeting: clean(i.meetingTitle, 60) } : null),
    ...(i.dueDate && /^\d{4}-\d{2}-\d{2}/.test(i.dueDate) ? { due: i.dueDate.slice(0, 10) } : null),
    ...(i.status === "looks_done" && i.suggestedStatus
      ? { daveSuggests: i.suggestedStatus === "dropped" ? "dropped" : "done" }
      : null),
  };
}

async function items(ctx: MeetingToolContext) {
  const r = await ctx.client.get(ITEMS_PATH, ItemsSchema);
  if (!r.ok) return r;
  return { ok: true as const, value: [...r.value.promises, ...r.value.asks] };
}

/** The item, freshly read, or the result to give instead. */
async function find(
  args: Record<string, unknown>,
  ctx: MeetingToolContext,
): Promise<Item | ToolResult> {
  const id = arg(args, "itemId", 40);
  if (!id || !ITEM_ID.test(id)) return fail("itemId from review_meeting_items is required.");
  const r = await items(ctx);
  if (!r.ok) return unavailable(r.say);
  return (
    r.value.find((i) => i.id === id) ??
    good({
      done: false,
      stale: true,
      say: "DAVE doesn't have that one open any more; review again.",
    })
  );
}

const isResult = (x: Item | ToolResult): x is ToolResult => "ok" in x && "output" in x;

function yes(args: Record<string, unknown>, ctx: MeetingToolContext, subject: string): boolean {
  return args.userConfirmed === true && ctx.confirm.redeem(arg(args, "confirmToken", 40), subject);
}

const STATUS_ACTIONS = ["done", "dropped", "confirm", "not_yet", "open"] as const;
type StatusAction = (typeof STATUS_ACTIONS)[number];
/** These close a promise: never without the user's own yes. */
const CLOSING: ReadonlySet<StatusAction> = new Set(["done", "dropped", "confirm"]);

export const strengthSubject = (id: string) => `dave-firm:${id}`;
export const statusSubject = (id: string, action: string) => `dave-status:${id}:${action}`;

function changed(r: { ok: false; say: string; stale?: true; notFound?: true }): ToolResult {
  if (r.stale)
    return good({ done: false, stale: true, say: "That changed in DAVE; review again." });
  if (r.notFound) return good({ done: false, stale: true, say: "DAVE doesn't know that item." });
  return unavailable(r.say);
}

export async function runMeetingTool(
  name: string,
  args: Record<string, unknown>,
  ctx: MeetingToolContext,
): Promise<ToolResult> {
  switch (name) {
    case "review_meeting_items": {
      const r = await items(ctx);
      if (!r.ok) return unavailable(r.say);
      const project = arg(args, "project", 80)?.toLowerCase();
      const pool = r.value.filter(
        (i) => !project || (i.projectName ?? "").toLowerCase().includes(project),
      );
      const looksDone = pool.filter((i) => i.status === "looks_done");
      const tentative = pool.filter(
        (i) =>
          i.strength === "tentative" && i.strengthSource !== "user" && i.status !== "looks_done",
      );
      const total = looksDone.length + tentative.length;
      return good({
        looksDone: looksDone.slice(0, 8).map(view),
        toConfirm: tentative.slice(0, 8).map(view),
        say:
          total === 0
            ? "Nothing in the meetings needs reviewing."
            : `${looksDone.length} ${looksDone.length === 1 ? "item looks" : "items look"} done and ${tentative.length} tentative ${tentative.length === 1 ? "item needs" : "items need"} confirming.`,
        next: "Go through them one at a time. Closing or confirming one needs the user's yes.",
      });
    }

    case "confirm_meeting_item": {
      const item = await find(args, ctx);
      if (isResult(item)) return item;
      if (item.strength === "firm")
        return good({ done: true, itemId: item.id, say: "That's already a firm promise." });
      const subject = strengthSubject(item.id);
      if (!yes(args, ctx, subject))
        return good({
          needsConfirmation: true,
          confirmToken: ctx.confirm.issue(subject),
          itemId: item.id,
          question: `Make this a firm ${kindWord(item)}: ${clean(item.text, 120)}?`,
        });
      const r = await ctx.client.post(itemPath(item.id, "strength"), { strength: "firm" }, Item);
      if (!r.ok) return changed(r);
      return good({ done: true, itemId: item.id, say: "Marked firm in DAVE." });
    }

    case "update_meeting_item_status": {
      const raw = arg(args, "status", 20);
      const action = STATUS_ACTIONS.find((s) => s === raw);
      if (!action) return fail("status must be done, dropped, confirm, not_yet or open.");
      const item = await find(args, ctx);
      if (isResult(item)) return item;
      if ((action === "confirm" || action === "not_yet") && item.status !== "looks_done")
        return good({ done: false, stale: true, say: "DAVE isn't suggesting that one is done." });
      if (CLOSING.has(action)) {
        const subject = statusSubject(item.id, action);
        if (!yes(args, ctx, subject)) {
          const outcome =
            action === "confirm"
              ? item.suggestedStatus === "dropped"
                ? "dropped"
                : "done"
              : action;
          return good({
            needsConfirmation: true,
            confirmToken: ctx.confirm.issue(subject),
            itemId: item.id,
            question: `Close this ${kindWord(item)} as ${outcome}: ${clean(item.text, 120)}?`,
          });
        }
      }
      const r = await ctx.client.post(itemPath(item.id, "status"), { action }, Item);
      if (!r.ok) return changed(r);
      return good({
        done: true,
        itemId: item.id,
        status: r.value.status ?? action,
        say: CLOSING.has(action) ? "Closed in DAVE." : "Reopened in DAVE.",
      });
    }

    case "sync_meetings": {
      const r = await ctx.client.post("/api/meetings/sync", {}, SyncSchema);
      if (!r.ok)
        return r.stale
          ? good({ syncing: false, say: "DAVE can't fetch meetings: Fathom isn't set up in DAVE." })
          : unavailable(r.say);
      return good({
        syncing: true,
        say: "DAVE is fetching new meetings. Ask me to review them in a minute.",
      });
    }

    default:
      return fail(`Unknown tool '${name}'.`);
  }
}
