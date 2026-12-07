/**
 * Shared test wiring for Pew's Play integration: a fake Play service, a fake
 * DAVE serving proposals, `PlayOps` over them, and a `ToolExecutor` the way a
 * voice call drives it. Test-only; imported by `*.test.ts`.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaveClient } from "../voice/dave.js";
import { Orchestrator, type VoiceHost } from "../voice/dispatcher.js";
import { buildRegistry } from "../voice/registry.js";
import { VoiceStore } from "../voice/store.js";
import { ToolExecutor } from "../voice/taskTools.js";
import { AuthStore } from "./authStore.js";
import { PlayClient } from "./client.js";
import { FakePlay, fakeProposal } from "./fakePlay.js";
import { PlayOps, type PlayNotice } from "./service.js";

export const DAVE_ORIGIN = "http://127.0.0.1:4317";

/** DAVE answering only the proposal routes (and CSRF), recording every request. */
export function fakeDaveProposals(proposals: Record<string, unknown>[]) {
  const seen: { method: string; path: string }[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    seen.push({ method, path: url.pathname });
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    if (method === "GET" && url.pathname === "/api/intel/proposals") {
      return json({
        schema: "dave.objective-proposal-list/v1",
        generatedAt: "2026-12-07T00:00:00Z",
        proposals,
      });
    }
    const m = /^\/api\/intel\/proposals\/([^/]+)$/.exec(url.pathname);
    if (method === "GET" && m) {
      const found = proposals.find((p) => p.proposalId === m[1]);
      return found ? json(found) : json({ error: "not_found" }, 404);
    }
    return json({ error: "not_found" }, 404);
  }) as unknown as typeof fetch;
  return { seen, client: new DaveClient({ off: false, origin: DAVE_ORIGIN }, impl) };
}

export interface Kit {
  fake: FakePlay;
  ops: PlayOps;
  auth: AuthStore;
  dir: string;
  emitted: unknown[];
  notices: PlayNotice[];
  store: VoiceStore;
  orchestrator: Orchestrator;
  starts: string[];
  dave: ReturnType<typeof fakeDaveProposals>;
  call: (
    name: string,
    args?: Record<string, unknown>,
    callId?: string,
  ) => ReturnType<ToolExecutor["handle"]>;
  close: () => Promise<void>;
}

export async function playKit(
  opts: { proposals?: Record<string, unknown>[]; paths?: string[]; play?: boolean } = {},
): Promise<Kit> {
  const dir = await mkdtemp(join(tmpdir(), "pew2-playkit-"));
  const fake = await new FakePlay().start();
  await fake.writeServiceFile(join(dir, "service.json"));
  const client = new PlayClient({
    serviceFile: join(dir, "service.json"),
    keyFile: join(dir, "data", "play-operator.json"),
    startService: null,
  });
  const auth = await AuthStore.open(join(dir, "data", "play-auth.json"));
  const emitted: unknown[] = [];
  const notices: PlayNotice[] = [];
  const ops = new PlayOps({
    client,
    auth,
    emit: (m) => emitted.push(m),
    notify: (n) => notices.push(n),
    watcher: { minRetryMs: 5, maxRetryMs: 20 },
  });
  const store = VoiceStore.memory();
  const starts: string[] = [];
  const host: VoiceHost = {
    async startSession(providerId, cwd) {
      starts.push(`${providerId}:${cwd}`);
      return "s1";
    },
    prompt: () => new Promise<void>(() => {}),
    async cancel() {},
    answerPermission: () => true,
    answerAsk: () => true,
    hasSession: () => true,
    lastText: () => undefined,
  };
  const orchestrator = new Orchestrator(store, host);
  const projects = buildRegistry(
    opts.paths ?? ["/code/billing-api", "/code/web-app", "/code/pew2"],
    {},
  );
  const dave = fakeDaveProposals(opts.proposals ?? [fakeProposal()]);
  const executor = new ToolExecutor({
    store,
    orchestrator,
    projects: async () => projects,
    usableProviders: () => ["echo", "ezcoder"],
    rememberAlias: async () => {},
    dave: dave.client,
    ...(opts.play === false ? null : { play: ops }),
  });
  let n = 0;
  return {
    fake,
    ops,
    auth,
    dir,
    emitted,
    notices,
    store,
    orchestrator,
    starts,
    dave,
    call: (name, args = {}, callId = `c${++n}`) => executor.handle({ callId, name, args }),
    close: async () => {
      await ops.stop();
      await fake.stop();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

export const until = async (check: () => boolean, ms = 3000): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
};
