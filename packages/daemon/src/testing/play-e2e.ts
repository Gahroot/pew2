/**
 * Cross-repo e2e harness for Pew's EZ Coder Play integration (not part of
 * `npm test`). Drives the daemon's real task tools exactly as a voice call
 * does — including the confirm-token round trip of a spoken yes — and
 * simulates a tap from the paired phone, against a REAL Play service and a
 * REAL DAVE. Each command prints one JSON line and exits 0 when the step
 * behaved as expected (including an expected refusal), 1 otherwise.
 *
 * Environment:
 *   PEW2_PLAY_SERVICE_FILE  Play's service.json (default: $EZ_PLAY_HOME/service.json,
 *                           else $HOME/.ezcoder/play/service.json)
 *   PEW2_DAVE_URL           DAVE's loopback origin (default http://127.0.0.1:4317)
 *   PEW2_E2E_DATA           Pew's data dir for this run: grant key, authorization
 *                           store and voice state persist here between commands
 *                           (default $TMPDIR/pew2-play-e2e)
 *   PEW2_E2E_PROJECTS       Colon-separated repository paths Pew knows (its registry)
 *   PEW2_E2E_START=1        Let the harness start `ezcoder play-service start --detach`
 *                           (PEW2_EZCODER_BIN picks the binary). Default: never start.
 *   PEW2_E2E_DEVICE         Paired device id for simulated taps (default "e2e-phone")
 *
 * Usage (bun run packages/daemon/src/testing/play-e2e.ts <command> ...):
 *   proposals                          DAVE's proposals as check_backlog sees them
 *   delegate <daveId>                  delegate_backlog_item (plans; runs nothing)
 *   plan <daveId|po_id>                plan_backlog_item: plan, projects, jobs, order
 *   start <po_id>                      start_planned_work: ask, then spoken yes with the token
 *   start-unconfirmed <po_id>          start without a yes: must be refused, no execute grant
 *   status [po_id]                     work_status (recommendation/authorized/claimed/observed/verified)
 *   waiting                            Play approvals as list_waiting reports them
 *   approve <pa_id> | deny <pa_id>     answer_play_approval by voice (approve: token round trip)
 *   control <po_id> <cancel|pause|resume|retry> [pj_id]
 *   scope <pa_id>                      expand_scope with a spoken yes
 *   evidence <po_id>                   show_evidence (artifact ids only) + fetch each artifact's size
 *   verify <po_id>                     verify_work with a spoken yes
 *   channels | message <ch_id> <text>  list_channels / message_captain (spoken yes)
 *   tap <action> <json>                phone tap: action approve|deny|authorize|verify|cancel|pause|
 *                                      resume|retry, json = {"objectiveId","planHash","approvalId",
 *                                      "actionHash","evidenceHash","jobId","confirmed"} (hashes are
 *                                      filled from Play's live record when omitted)
 *   tap-replay <action> <json>         the same tap frame twice: second must be refused "replayed"
 *   forge <po_id>                      fabricated / expired / replayed / stale grants: each must be
 *                                      rejected by Play (bad_mac, expired, replayed, stale|mismatch)
 *   wait <eventType> [timeoutMs]       follow Play's events until one of that type arrives
 *   grants                             Pew's authorization audit (what the operator authorized)
 *
 * Example:
 *   export PEW2_E2E_PROJECTS=/tmp/e2e/repo-a:/tmp/e2e/repo-b PEW2_E2E_DATA=/tmp/e2e/pew
 *   H="bun run packages/daemon/src/testing/play-e2e.ts"
 *   $H plan 0123456789abcdef            # -> {"ok":true,"output":{"objectiveId":"po_…",…}}
 *   $H start-unconfirmed po_…           # -> refused, nothing runs
 *   $H start po_…                       # -> started
 *   $H wait approval.requested 120000
 *   $H waiting ; $H deny pa_… ; $H forge po_…
 *   $H wait objective.state ; $H evidence po_… ; $H verify po_…
 */
import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { wire } from "@pew2/protocol";
import { AuthStore } from "../play/authStore.js";
import { PlayClient, playConfig, spawnPlayService } from "../play/client.js";
import { mintGrant, type Grant } from "../play/grants.js";
import { PlayOps } from "../play/service.js";
import { readEvent, readObjective } from "../play/types.js";
import { daveClient } from "../voice/dave.js";
import { Orchestrator, type VoiceHost } from "../voice/dispatcher.js";
import { buildRegistry } from "../voice/registry.js";
import { VoiceStore } from "../voice/store.js";
import { ToolExecutor } from "../voice/taskTools.js";
import { runVoiceTool, type VoicePort } from "../voice/tools.js";

type Out = Record<string, unknown>;

const env = process.env;
const dataDir = env.PEW2_E2E_DATA?.trim() || join(tmpdir(), "pew2-play-e2e");
const device = env.PEW2_E2E_DEVICE?.trim() || "e2e-phone";
const config = playConfig(env);

/** No direct agent launches, ever: backlog work must go through Play. */
const forbiddenHost: VoiceHost = {
  startSession: () => Promise.reject(new Error("play-e2e: a direct agent launch was attempted")),
  prompt: () => Promise.reject(new Error("play-e2e: no direct prompts")),
  cancel: async () => undefined,
  answerPermission: () => false,
  answerAsk: () => false,
  hasSession: () => false,
  lastText: () => undefined,
};

async function setup() {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const client = new PlayClient({
    serviceFile: config.serviceFile,
    keyFile: join(dataDir, "play-operator.json"),
    startService: env.PEW2_E2E_START === "1" ? spawnPlayService(config.ezcoder, env) : null,
    // The harness drives a development EZ Coder build, which may predate the
    // release version Pew requires; PEW2_PLAY_MIN_VERSION still applies when set.
    minVersion: env.PEW2_PLAY_MIN_VERSION ? config.minVersion : "0.0.0",
  });
  const auth = await AuthStore.open(join(dataDir, "play-auth.json"));
  const ops = new PlayOps({ client, auth });
  const store = await VoiceStore.open(join(dataDir, "voice-state.json"));
  const orchestrator = new Orchestrator(store, forbiddenHost);
  const paths = (env.PEW2_E2E_PROJECTS ?? "").split(":").filter(Boolean);
  const projects = buildRegistry(paths, {});
  const dave = daveClient(env);
  const executor = new ToolExecutor({
    store,
    orchestrator,
    projects: async () => projects,
    usableProviders: () => ["ezcoder"],
    rememberAlias: async () => undefined,
    ...(dave ? { dave } : null),
    play: ops,
  });
  let n = 0;
  const run = `e2e-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
  const call = async (name: string, args: Out = {}): Promise<Out> => {
    const r = await executor.handle({ callId: `${run}-${++n}`, name, args });
    return { ok: r.ok, ...(r.ok ? { output: r.output } : { error: r.error }) };
  };
  /** A spoken yes: ask once, then answer with the token the tool handed out. */
  const withYes = async (name: string, args: Out): Promise<Out> => {
    const first = await call(name, args);
    const o = first.output as Out | undefined;
    if (!o?.needsConfirmation) return { asked: false, first };
    const second = await call(name, { ...args, confirmToken: o.confirmToken, userConfirmed: true });
    return { asked: true, question: o.question, ...second };
  };
  return {
    client,
    auth,
    ops,
    store,
    call,
    withYes,
    flush: () => Promise.all([auth.flush(), store.flush()]),
  };
}

type Kit = Awaited<ReturnType<typeof setup>>;
const out = (r: Out) => (r.output ?? {}) as Out;

/** Fill a tap's hashes from Play's live record, as the phone's card would show them. */
async function tapFrame(kit: Kit, action: string, given: Out): Promise<wire.PlayAnswer> {
  const frame: Out = {
    t: "play.answer",
    requestId: `tap-${Date.now()}`,
    nonce: randomBytes(16).toString("hex"),
    action,
    ...given,
  };
  if (typeof given.objectiveId === "string") {
    const o = await kit.ops.objective(given.objectiveId);
    if (o.ok) {
      if (action === "authorize" && !given.planHash && o.value.planHash)
        frame.planHash = o.value.planHash;
      if (action === "verify" && !given.evidenceHash && o.value.evidenceHash)
        frame.evidenceHash = o.value.evidenceHash;
    }
  }
  if (typeof given.approvalId === "string" && !given.actionHash) {
    const list = await kit.ops.pendingApprovals();
    const a = list.ok ? list.value.find((x) => x.approvalId === given.approvalId) : undefined;
    if (a) frame.actionHash = a.actionHash;
  }
  return frame as unknown as wire.PlayAnswer;
}

/** Send one hand-made grant; Play must refuse it with one of `expect`. */
async function forged(
  kit: Kit,
  label: string,
  path: string,
  grant: Grant,
  expect: string[],
): Promise<Out> {
  const r = await kit.client.withGrant(path, { grant });
  const reason = r.ok ? "accepted" : r.reason;
  return { label, reason, pass: expect.includes(reason) };
}

async function forge(kit: Kit, objectiveId: string): Promise<{ pass: boolean; out: Out }> {
  const key = await kit.client.grantKey();
  if (!key.ok) return { pass: false, out: { error: key.say } };
  const o = await kit.ops.objective(objectiveId);
  if (!o.ok) return { pass: false, out: { error: o.say } };
  const operator = { id: "e2e-forger", via: "voice" as const };
  const pause = { objectiveId, action: "pause" };
  const control = `/play/v1/objectives/${objectiveId}/control`;
  const results: Out[] = [];
  // Expired: signed correctly, but issued two hours ago with a 15-minute life.
  results.push(
    await forged(
      kit,
      "expired",
      control,
      mintGrant(key.value, {
        kind: "control",
        operator,
        subject: pause,
        now: Date.now() - 2 * 3600_000,
      }),
      ["expired"],
    ),
  );
  // Stale: an execute grant for a plan that is not the plan.
  results.push(
    await forged(
      kit,
      "stale",
      `/play/v1/objectives/${objectiveId}/authorize`,
      mintGrant(key.value, {
        kind: "execute",
        operator,
        subject: {
          objectiveId,
          planHash: "0".repeat(64),
          proposalRevision: o.value.revision ?? "",
          projects: o.value.projects,
        },
        now: Date.now(),
      }),
      ["stale", "mismatch", "not_pending"],
    ),
  );
  // Replayed: a resume grant (harmless if accepted once) sent twice.
  const resume = mintGrant(key.value, {
    kind: "control",
    operator,
    subject: { objectiveId, action: "resume" },
    now: Date.now(),
  });
  const firstUse = await kit.client.withGrant(control, { grant: resume });
  results.push({
    label: "replay-first-use",
    reason: firstUse.ok ? "accepted" : firstUse.reason,
    pass: true,
  });
  results.push(await forged(kit, "replayed", control, resume, ["replayed"]));
  // Fabricated: a random key, so the MAC is wrong. Sent last: a bad_mac makes the client
  // re-pair (rotating the key), which would turn the correctly signed grants above into bad_mac.
  results.push(
    await forged(
      kit,
      "fabricated",
      control,
      mintGrant(randomBytes(32), { kind: "control", operator, subject: pause, now: Date.now() }),
      ["bad_mac"],
    ),
  );
  return { pass: results.every((r) => r.pass === true), out: { results } };
}

async function wait(
  kit: Kit,
  type: string,
  timeoutMs: number,
): Promise<{ pass: boolean; out: Out }> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  let found: Out | undefined;
  // Replays from the start of Play's history so an event that already happened is found too.
  await kit.client.stream(
    0,
    (raw) => {
      const e = readEvent(raw);
      if (e && e.type === type && !found) {
        found = {
          seq: e.seq,
          type: e.type,
          objectiveId: e.objectiveId,
          jobId: e.jobId,
          approvalId: e.approvalId,
          summary: e.summary,
        };
        abort.abort();
      }
    },
    abort.signal,
  );
  clearTimeout(timer);
  return { pass: !!found, out: found ?? { timedOut: true, type } };
}

async function main(argv: string[]): Promise<{ pass: boolean; out: Out }> {
  const [command, ...rest] = argv;
  const kit = await setup();
  const a = (i: number) => rest[i] ?? "";
  try {
    switch (command) {
      case "proposals": {
        const r = await kit.call("work_status");
        return { pass: r.ok === true, out: r };
      }
      case "delegate": {
        const r = await kit.call("delegate_backlog_item", { objectiveId: a(0) });
        return { pass: r.ok === true, out: r };
      }
      case "plan": {
        const r = await kit.call("plan_backlog_item", { objectiveId: a(0) });
        return { pass: r.ok === true && !!out(r).objectiveId, out: r };
      }
      case "start": {
        const r = await kit.withYes("start_planned_work", { objectiveId: a(0) });
        return { pass: out(r).started === true, out: r };
      }
      case "start-unconfirmed": {
        const before = kit.auth.grants().filter((g) => g.kind === "execute").length;
        const r = await kit.call("start_planned_work", { objectiveId: a(0), userConfirmed: true });
        const after = kit.auth.grants().filter((g) => g.kind === "execute").length;
        return {
          pass: out(r).needsConfirmation === true && after === before,
          out: { ...r, executeGrantsMinted: after - before },
        };
      }
      case "status": {
        const r = await kit.call("work_status", rest[0] ? { objectiveId: a(0) } : {});
        return { pass: r.ok === true, out: r };
      }
      case "waiting": {
        await kit.ops.pendingApprovals();
        const port = {
          items: () => [],
          playWaiting: () => kit.ops.waiting(),
        } as unknown as VoicePort;
        const r = JSON.parse(runVoiceTool("list_waiting", "{}", port).output) as Out;
        return { pass: true, out: r };
      }
      case "approve": {
        const r = await kit.withYes("answer_play_approval", {
          approvalId: a(0),
          decision: "approve",
        });
        return { pass: out(r).answered === "approve", out: r };
      }
      case "deny": {
        const r = await kit.call("answer_play_approval", { approvalId: a(0), decision: "deny" });
        return { pass: out(r).answered === "deny", out: r };
      }
      case "control": {
        const r = await kit.withYes("control_work", {
          objectiveId: a(0),
          action: a(1),
          ...(rest[2] ? { jobId: a(2) } : null),
        });
        const done = out(r).done === true || out((r.first as Out | undefined) ?? {}).done === true;
        return { pass: done, out: r };
      }
      case "scope": {
        const r = await kit.withYes("expand_scope", { approvalId: a(0) });
        return { pass: out(r).done === true, out: r };
      }
      case "evidence": {
        const r = await kit.call("show_evidence", { objectiveId: a(0) });
        const ids = ((out(r).artifacts as { artifactId: string }[] | undefined) ?? []).map(
          (x) => x.artifactId,
        );
        const fetched: Out[] = [];
        for (const id of ids) {
          const bytes = await kit.ops.artifact(id);
          fetched.push(
            bytes.ok
              ? {
                  artifactId: id,
                  mimeType: bytes.value.mimeType,
                  bytes: bytes.value.bytes.byteLength,
                }
              : { artifactId: id, error: bytes.reason },
          );
        }
        return { pass: r.ok === true, out: { ...r, fetched } };
      }
      case "verify": {
        const r = await kit.withYes("verify_work", { objectiveId: a(0) });
        return { pass: out(r).verified === true, out: r };
      }
      case "channels": {
        const r = await kit.call("list_channels");
        return { pass: r.ok === true, out: r };
      }
      case "message": {
        const r = await kit.withYes("message_captain", {
          channelId: a(0),
          text: rest.slice(1).join(" "),
        });
        return { pass: out(r).sent === true, out: r };
      }
      case "tap": {
        const frame = await tapFrame(kit, a(0), JSON.parse(a(1) || "{}") as Out);
        const r = await kit.ops.tap(frame, device);
        return { pass: r.ok, out: { frame: { ...frame, nonce: "…" }, result: r } };
      }
      case "tap-replay": {
        const frame = await tapFrame(kit, a(0), JSON.parse(a(1) || "{}") as Out);
        const first = await kit.ops.tap(frame, device);
        const second = await kit.ops.tap(frame, device);
        return { pass: !second.ok && second.reason === "replayed", out: { first, second } };
      }
      case "forge":
        return await forge(kit, a(0));
      case "wait":
        return await wait(kit, a(0), Number(rest[1]) || 60_000);
      case "grants":
        return { pass: true, out: { proposals: kit.auth.proposals(), grants: kit.auth.grants() } };
      case "objective": {
        const r = await kit.client.call("GET", `/play/v1/objectives/${encodeURIComponent(a(0))}`);
        return {
          pass: r.ok,
          out: r.ok ? { objective: readObjective(r.value) } : { error: r.reason },
        };
      }
      default:
        return {
          pass: false,
          out: { error: `unknown command '${command ?? ""}'; see the header of play-e2e.ts` },
        };
    }
  } finally {
    await kit.flush();
  }
}

main(process.argv.slice(2))
  .then(({ pass, out: result }) => {
    console.log(JSON.stringify({ command: process.argv[2], pass, ...result }));
    process.exit(pass ? 0 : 1);
  })
  .catch((error: unknown) => {
    console.log(
      JSON.stringify({
        command: process.argv[2],
        pass: false,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    process.exit(1);
  });
