import { expect, test } from "bun:test";
import { BACKLOG_TOOLS, DaveClient, davePostAllowed } from "./dave.js";
import { Orchestrator, type VoiceHost } from "./dispatcher.js";
import { MEETING_TOOL_NAMES } from "./meetingReview.js";
import { buildRegistry } from "./registry.js";
import { VoiceStore } from "./store.js";
import { isTaskTool, ToolExecutor } from "./taskTools.js";

const ORIGIN = "http://127.0.0.1:4317";
const TENTATIVE = `mi-${"a".repeat(24)}`;
const LOOKS_DONE = `mi-${"b".repeat(24)}`;
const FIRM = `mi-${"c".repeat(24)}`;

interface Seen {
  method: string;
  path: string;
  search: string;
  origin: string | null;
  csrf: string | null;
  body: unknown;
}

function items() {
  return {
    promises: [
      {
        id: TENTATIVE,
        kind: "commitment",
        text: "Send Acme the invoice export, mail bob@acme.example",
        status: "open",
        strength: "tentative",
        strengthSource: "analysis",
        projectName: "billing-api",
        meetingTitle: "Acme weekly",
        dueDate: "2026-12-10",
        quote: "VERBATIM we will totally ship it",
        statusNote: "VERBATIM note",
      },
      {
        id: LOOKS_DONE,
        kind: "commitment",
        text: "Fix the login page",
        status: "looks_done",
        suggestedStatus: "done",
        strength: "firm",
        projectName: "web-app",
        meetingTitle: "Kickoff",
      },
      { id: FIRM, kind: "commitment", text: "Firm one", status: "open", strength: "firm" },
    ],
    asks: [],
  };
}

/** A fake DAVE: a route table by "METHOD path", recording every request. */
function harness() {
  const seen: Seen[] = [];
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const routes: Record<string, (s: Seen) => Response> = {
    "GET /api/security/csrf": () => json({ token: "csrf-1" }),
    "GET /api/meetings/items": (s) =>
      s.search === "?caller=pew" ? json(items()) : json({ error: "quotes" }, 400),
    [`POST /api/meetings/items/${TENTATIVE}/strength`]: (s) =>
      json({ ...items().promises[0], strength: (s.body as { strength: string }).strength }),
    [`POST /api/meetings/items/${LOOKS_DONE}/status`]: () =>
      json({ ...items().promises[1], status: "done" }),
    [`POST /api/meetings/items/${TENTATIVE}/status`]: (s) =>
      json({ ...items().promises[0], status: (s.body as { action: string }).action }),
    "POST /api/meetings/sync": () => json({ sync: { running: true } }, 202),
  };
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const headers = new Headers(init?.headers);
    const s: Seen = {
      method: init?.method ?? "GET",
      path: url.pathname,
      search: url.search,
      origin: headers.get("origin"),
      csrf: headers.get("x-dave-csrf"),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    seen.push(s);
    const route = routes[`${s.method} ${s.path}`];
    return route ? route(s) : new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  const store = VoiceStore.memory();
  const host: VoiceHost = {
    async startSession() {
      return "s1";
    },
    prompt: () => new Promise<void>(() => {}),
    async cancel() {},
    answerPermission: () => true,
    answerAsk: () => true,
    hasSession: () => true,
    lastText: () => undefined,
  };
  const projects = buildRegistry(["/code/billing-api"], {});
  const executor = new ToolExecutor({
    store,
    orchestrator: new Orchestrator(store, host),
    projects: async () => projects,
    usableProviders: () => ["echo"],
    rememberAlias: async () => {},
    dave: new DaveClient({ off: false, origin: ORIGIN }, impl),
  });
  let n = 0;
  const call = (name: string, args: Record<string, unknown> = {}) =>
    executor.handle({ callId: `c${++n}`, name, args });
  const posts = () => seen.filter((s) => s.method === "POST");
  return { seen, call, posts };
}

const out = (r: { output: unknown }) => r.output as Record<string, unknown>;

test("the meeting tools are offered with the backlog tools and routed as task tools", () => {
  const names = BACKLOG_TOOLS.map((t) => t.name);
  for (const name of MEETING_TOOL_NAMES) {
    expect(names).toContain(name);
    expect(isTaskTool(name)).toBe(true);
  }
});

test("the POST allow-list gains exactly the item status/strength (caller=pew) and sync routes", () => {
  expect(davePostAllowed(`/api/meetings/items/${TENTATIVE}/status?caller=pew`)).toBe(true);
  expect(davePostAllowed(`/api/meetings/items/${TENTATIVE}/strength?caller=pew`)).toBe(true);
  expect(davePostAllowed("/api/meetings/sync")).toBe(true);
  for (const bad of [
    `/api/meetings/items/${TENTATIVE}/status`,
    `/api/meetings/items/${TENTATIVE}/status?caller=app`,
    `/api/meetings/items/${TENTATIVE}/notes?caller=pew`,
    "/api/meetings/items/x/status?caller=pew",
    "/api/meetings/settings",
    "/api/meetings/sync?x=1",
  ])
    expect(davePostAllowed(bad)).toBe(false);
});

test("review lists tentative and looks-done items, quote-free, through ?caller=pew with DAVE's Origin", async () => {
  const h = harness();
  const r = out(await h.call("review_meeting_items"));
  expect(r.say).toBe("1 item looks done and 1 tentative item needs confirming.");
  expect(r.toConfirm).toEqual([
    {
      itemId: TENTATIVE,
      kind: "promise",
      text: "Send Acme the invoice export, mail someone",
      project: "billing-api",
      meeting: "Acme weekly",
      due: "2026-12-10",
    },
  ]);
  expect(r.looksDone).toEqual([
    expect.objectContaining({ itemId: LOOKS_DONE, daveSuggests: "done" }),
  ]);
  expect(JSON.stringify(r)).not.toContain("VERBATIM");
  const get = h.seen.find((s) => s.path === "/api/meetings/items")!;
  expect(get.search).toBe("?caller=pew");
  expect(get.origin).toBe(ORIGIN);
  expect(h.posts()).toHaveLength(0);
});

test("confirm_meeting_item asks first, then makes it firm with the CSRF token", async () => {
  const h = harness();
  const ask = out(await h.call("confirm_meeting_item", { itemId: TENTATIVE }));
  expect(ask).toMatchObject({ needsConfirmation: true, itemId: TENTATIVE });
  expect(String(ask.question)).toContain("Make this a firm promise");
  expect(h.posts()).toHaveLength(0);
  // A made-up token does nothing.
  const fake = out(
    await h.call("confirm_meeting_item", {
      itemId: TENTATIVE,
      confirmToken: "cf_nope",
      userConfirmed: true,
    }),
  );
  expect(fake.needsConfirmation).toBe(true);
  expect(h.posts()).toHaveLength(0);
  const again = out(await h.call("confirm_meeting_item", { itemId: TENTATIVE }));
  const done = out(
    await h.call("confirm_meeting_item", {
      itemId: TENTATIVE,
      confirmToken: again.confirmToken,
      userConfirmed: true,
    }),
  );
  expect(done).toMatchObject({ done: true, say: "Marked firm in DAVE." });
  const [post] = h.posts();
  expect(post).toMatchObject({
    path: `/api/meetings/items/${TENTATIVE}/strength`,
    search: "?caller=pew",
    origin: ORIGIN,
    csrf: "csrf-1",
    body: { strength: "firm" },
  });
});

test("closing a promise needs a spoken yes bound to that item and outcome; reopening does not", async () => {
  const h = harness();
  const ask = out(
    await h.call("update_meeting_item_status", { itemId: LOOKS_DONE, status: "confirm" }),
  );
  expect(ask).toMatchObject({ needsConfirmation: true });
  expect(String(ask.question)).toContain("Close this promise as done: Fix the login page");
  // A token for "confirm" cannot close another item, or the same one as dropped.
  const wrongItem = out(
    await h.call("update_meeting_item_status", {
      itemId: TENTATIVE,
      status: "done",
      confirmToken: ask.confirmToken,
      userConfirmed: true,
    }),
  );
  expect(wrongItem.needsConfirmation).toBe(true);
  const noYes = out(
    await h.call("update_meeting_item_status", {
      itemId: LOOKS_DONE,
      status: "confirm",
      confirmToken: ask.confirmToken,
    }),
  );
  expect(noYes.needsConfirmation).toBe(true);
  expect(h.posts()).toHaveLength(0);

  const fresh = out(
    await h.call("update_meeting_item_status", { itemId: LOOKS_DONE, status: "confirm" }),
  );
  const closed = out(
    await h.call("update_meeting_item_status", {
      itemId: LOOKS_DONE,
      status: "confirm",
      confirmToken: fresh.confirmToken,
      userConfirmed: true,
    }),
  );
  expect(closed).toMatchObject({ done: true, status: "done", say: "Closed in DAVE." });
  expect(h.posts()).toEqual([
    expect.objectContaining({
      path: `/api/meetings/items/${LOOKS_DONE}/status`,
      search: "?caller=pew",
      body: { action: "confirm" },
    }),
  ]);

  // Reopening (not_yet on a looks-done item / open) goes straight through.
  const h2 = harness();
  const reopened = out(
    await h2.call("update_meeting_item_status", { itemId: TENTATIVE, status: "open" }),
  );
  expect(reopened).toMatchObject({ done: true, say: "Reopened in DAVE." });
  // not_yet only answers a "looks done" suggestion.
  const notSuggested = out(
    await h2.call("update_meeting_item_status", { itemId: TENTATIVE, status: "not_yet" }),
  );
  expect(notSuggested).toMatchObject({ done: false, stale: true });
});

test("dropped needs its own yes; an unknown item id never posts", async () => {
  const h = harness();
  const ask = out(
    await h.call("update_meeting_item_status", { itemId: TENTATIVE, status: "dropped" }),
  );
  expect(String(ask.question)).toContain("as dropped");
  const gone = out(
    await h.call("update_meeting_item_status", {
      itemId: `mi-${"d".repeat(24)}`,
      status: "done",
      userConfirmed: true,
      confirmToken: ask.confirmToken,
    }),
  );
  expect(gone).toMatchObject({ done: false, stale: true });
  expect(h.posts()).toHaveLength(0);
});

test("sync_meetings fetches without a token", async () => {
  const h = harness();
  const r = out(await h.call("sync_meetings"));
  expect(r).toMatchObject({ syncing: true });
  expect(h.posts()).toEqual([
    expect.objectContaining({ path: "/api/meetings/sync", csrf: "csrf-1", body: {} }),
  ]);
});
