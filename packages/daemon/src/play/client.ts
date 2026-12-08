/**
 * The loopback client for EZ Coder's Play service (`/play/v1`, contract §3).
 *
 * Play is a separate, persistent process the operator's desktop also uses.
 * This finds it through `~/.ezcoder/play/service.json` (port + token, 0600),
 * starts it once when it is absent or unhealthy (`ezcoder play-service start
 * --detach`, with backoff so a broken install is not respawned every tick),
 * pairs once to get the grant key, and keeps that key owner-only in Pew's data
 * dir. Everything goes to 127.0.0.1 with the `x-ez-token` header; redirects
 * are refused, bodies are capped, and nothing here throws to a caller — every
 * failure is a `PlayFailure` with a sentence the voice model may speak.
 */
import { spawn } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { writeFileAtomic } from "../atomic-file.js";
import { decodeKey, type Grant } from "./grants.js";
import { compareVersions, MIN_PLAY_VERSION } from "./launcher.js";

export interface ServiceInfo {
  port: number;
  token: string;
  pid?: number;
  version?: string;
}

export type PlayReason =
  | "unavailable"
  | "unpaired"
  | "stale"
  | "expired"
  | "replayed"
  | "mismatch"
  | "bad_mac"
  | "not_pending"
  | "not_found"
  | "refused"
  | "error";

export type PlayFailure = { ok: false; reason: PlayReason; say: string; status?: number };
export type PlayResult<T> = { ok: true; value: T } | PlayFailure;

/** The 409 reasons Play gives for a grant it will not accept. */
const GRANT_REASONS = new Set([
  "stale",
  "expired",
  "replayed",
  "mismatch",
  "bad_mac",
  "not_pending",
]);

const SAY: Record<PlayReason, string> = {
  unavailable: "EZ Coder's Play service isn't running on the computer.",
  unpaired: "Pew isn't paired with EZ Coder Play yet.",
  stale: "That changed since; check again.",
  expired: "That approval expired; ask again.",
  replayed: "That was already used; ask again.",
  mismatch: "That doesn't match what's waiting now; check again.",
  bad_mac: "EZ Coder Play didn't accept Pew's signature; Pew re-paired, so ask again.",
  not_pending: "That's already been answered.",
  not_found: "EZ Coder Play doesn't know that one.",
  refused: "EZ Coder Play refused that.",
  error: "EZ Coder Play answered with an error.",
};

/** Why Play can't be reached, in the operator's terms. */
export type PlayProblem = "not_installed" | "outdated" | "starting" | "down";

export const PROBLEM_SAY: Record<PlayProblem, string> = {
  not_installed: "EZ Coder isn't installed on the computer, so Play can't run.",
  outdated: "EZ Coder needs updating to use Play.",
  starting: "Play isn't running — starting it. Ask me again in a moment.",
  down: SAY.unavailable,
};

export const fail = (reason: PlayReason, say = SAY[reason], status?: number): PlayFailure => ({
  ok: false,
  reason,
  say,
  ...(status !== undefined ? { status } : null),
});

const MAX_REQUEST_BYTES = 256 * 1024;
const MAX_JSON_BYTES = 4 * 1024 * 1024;
/** What may be relayed to a phone in one frame (base64 inflates by a third). */
export const MAX_ARTIFACT_BYTES = 8 * 1024 * 1024;
const TIMEOUT_MS = 8_000;
const START_WAIT_MS = 15_000;
const START_BACKOFF_MS = 30_000;
const START_BACKOFF_MAX_MS = 10 * 60_000;

export interface PlayClientOptions {
  /** `~/.ezcoder/play/service.json` unless overridden (`PEW2_PLAY_SERVICE_FILE`). */
  serviceFile: string;
  /** Where the grant key lives: `<dataDir>/play-operator.json`, 0600. */
  keyFile: string;
  fetchImpl?: typeof fetch;
  /**
   * Start the service (`launcherStart`: `ezcoder play-service start --detach`
   * or the desktop app's bundled runtime). It may answer why nothing can be
   * started. Absent: never spawn.
   */
  startService?:
    (() => Promise<void | { ok: false; problem: "not_installed" | "outdated" } | undefined>) | null;
  /** The oldest Play a health check accepts (`MIN_PLAY_VERSION`). */
  minVersion?: string;
  now?: () => number;
  /** Test hook: wait between polls while the service starts. */
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  /** How long an operator request waits for a starting service (default: the whole start). */
  callWaitMs?: number;
}

export interface PlayConfig {
  off: boolean;
  serviceFile: string;
  ezcoder: string;
  /** `MIN_PLAY_VERSION`, or `PEW2_PLAY_MIN_VERSION` for a pre-release EZ Coder build (e2e). */
  minVersion: string;
}

/** `PEW2_PLAY=off` turns Play off; `PEW2_PLAY_SERVICE_FILE`/`PEW2_EZCODER_BIN` point elsewhere (tests, e2e). */
export function playConfig(env: NodeJS.ProcessEnv, home = homedir()): PlayConfig {
  const flag = env.PEW2_PLAY?.trim().toLowerCase();
  return {
    off: flag === "off" || flag === "0" || flag === "false",
    serviceFile:
      env.PEW2_PLAY_SERVICE_FILE?.trim() ||
      join(env.EZ_PLAY_HOME?.trim() || join(home, ".ezcoder", "play"), "service.json"),
    ezcoder: env.PEW2_EZCODER_BIN?.trim() || "ezcoder",
    minVersion: /^\d+\.\d+\.\d+$/.test(env.PEW2_PLAY_MIN_VERSION?.trim() ?? "")
      ? env.PEW2_PLAY_MIN_VERSION!.trim()
      : MIN_PLAY_VERSION,
  };
}

/** Run `ezcoder play-service start --detach` and wait for it to exit (it detaches itself). */
export function spawnPlayService(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): () => Promise<void> {
  return () =>
    new Promise<void>((resolve) => {
      let child;
      try {
        child = spawn(command, ["play-service", "start", "--detach"], {
          env,
          stdio: "ignore",
          detached: true,
        });
      } catch {
        resolve();
        return;
      }
      // Both listeners, or an unresolvable command kills the daemon (CLAUDE.md).
      child.once("error", () => resolve());
      child.once("spawn", () => undefined);
      child.once("exit", () => resolve());
      const timer = setTimeout(() => resolve(), START_WAIT_MS);
      timer.unref?.();
      child.unref();
    });
}

export class PlayClient {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private key?: Uint8Array;
  private starting?: Promise<void>;
  private lastStart = 0;
  private backoff = START_BACKOFF_MS;
  private pairing?: Promise<PlayResult<Uint8Array>>;
  /** Why the last attempt to reach Play failed; undefined once it answered. */
  problem?: PlayProblem;
  /** The version the healthy service reported. */
  version?: string;
  /** What the healthy service said it supports (`/play/v1/health` `features`); empty for an older Play. */
  features: ReadonlySet<string> = new Set();

  /** Whether the running Play supports `feature` (e.g. "requests"). Older Play: never. */
  supports(feature: string): boolean {
    return this.features.has(feature);
  }

  constructor(private readonly options: PlayClientOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  // ---- discovery ------------------------------------------------------------

  /** `service.json`, or undefined when absent or malformed. */
  async serviceInfo(): Promise<ServiceInfo | undefined> {
    let raw: string;
    try {
      raw = await readFile(this.options.serviceFile, "utf8");
    } catch {
      return undefined;
    }
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const port = parsed.port;
      const token = parsed.token;
      if (typeof port !== "number" || !Number.isInteger(port) || port <= 0 || port > 65535)
        return undefined;
      if (typeof token !== "string" || token.length < 8) return undefined;
      return {
        port,
        token,
        ...(typeof parsed.pid === "number" ? { pid: parsed.pid } : null),
        ...(typeof parsed.version === "string" ? { version: parsed.version } : null),
      };
    } catch {
      return undefined;
    }
  }

  /**
   * `GET /play/v1/health`: up, down, or up but older than this Pew needs. A
   * version that isn't a dotted number (a fake in tests) is not judged.
   */
  private async health(info: ServiceInfo): Promise<"ok" | "outdated" | "down"> {
    const r = await this.raw(info, "GET", "/play/v1/health", undefined, 2_000);
    if (!r.ok) return "down";
    if (!r.response.ok) {
      await r.response.body?.cancel().catch(() => undefined);
      return "down";
    }
    const body = (await readJson(r.response, 64 * 1024)) as
      { version?: unknown; features?: unknown } | undefined;
    const version = typeof body?.version === "string" ? body.version.slice(0, 40) : undefined;
    this.version = version;
    this.features = new Set(
      Array.isArray(body?.features)
        ? body.features.filter((f): f is string => typeof f === "string").slice(0, 50)
        : [],
    );
    // A service that advertises objectives is new enough whatever its number:
    // the EZ Coder app's bundled service reports its sidecar as 0.0.0.
    if (
      !this.features.has("objectives") &&
      version &&
      /^\d+\.\d+\.\d+/.test(version) &&
      compareVersions(version, this.options.minVersion ?? MIN_PLAY_VERSION) < 0
    )
      return "outdated";
    return "ok";
  }

  private unavailable(problem: PlayProblem): PlayFailure {
    this.problem = problem;
    return fail("unavailable", PROBLEM_SAY[problem]);
  }

  /** A start is under way (operators hear "starting it", not "not running"). */
  get isStarting(): boolean {
    return this.starting !== undefined;
  }

  /**
   * A healthy service, starting it once if needed. A start is attempted at
   * most once per backoff window (30 s, doubling to 10 min), and concurrent
   * callers share it. `waitMs` bounds how long this caller waits for a start
   * (a voice tool should not hold a call for the whole launch); the start
   * itself carries on, and the answer is then "starting it".
   */
  async connection(start = true, waitMs?: number): Promise<PlayResult<ServiceInfo>> {
    const info = await this.serviceInfo();
    const state = info ? await this.health(info) : "down";
    if (info && state === "ok") {
      this.backoff = START_BACKOFF_MS;
      this.problem = undefined;
      return { ok: true, value: info };
    }
    // Running but too old: starting another would only fight it for the lease.
    if (state === "outdated") return this.unavailable("outdated");
    const spawnIt = this.options.startService ?? undefined;
    if (!start || !spawnIt) {
      if (this.starting) return this.unavailable("starting");
      return this.unavailable(
        this.problem === "not_installed" || this.problem === "outdated" ? this.problem : "down",
      );
    }
    if (!this.starting) {
      if (this.now() - this.lastStart < this.backoff && this.lastStart > 0)
        return this.unavailable(
          this.problem === "not_installed" || this.problem === "outdated" ? this.problem : "down",
        );
      this.lastStart = this.now();
      this.problem = "starting";
      this.starting = (async () => {
        try {
          const outcome = await spawnIt().catch(() => undefined);
          if (outcome && outcome.ok === false) {
            this.problem = outcome.problem;
            this.backoff = Math.min(this.backoff * 2, START_BACKOFF_MAX_MS);
            return;
          }
          const deadline = this.now() + START_WAIT_MS;
          while (this.now() < deadline) {
            const next = await this.serviceInfo();
            if (next && (await this.health(next)) === "ok") {
              // A start that worked leaves no backoff: if it dies later, start it again.
              this.backoff = START_BACKOFF_MS;
              this.lastStart = 0;
              this.problem = undefined;
              return;
            }
            await this.sleep(500);
          }
          this.problem = "down";
          this.backoff = Math.min(this.backoff * 2, START_BACKOFF_MAX_MS);
        } finally {
          this.starting = undefined;
        }
      })();
    }
    const starting = this.starting;
    if (waitMs === undefined) await starting;
    else {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = await Promise.race([
        starting.then(() => false),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(true), waitMs);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
      if (late) return this.unavailable("starting");
    }
    const after = await this.serviceInfo();
    if (after && (await this.health(after)) === "ok") {
      this.problem = undefined;
      return { ok: true, value: after };
    }
    if (this.isStarting) return this.unavailable("starting");
    return this.unavailable(
      this.problem === "not_installed" || this.problem === "outdated" ? this.problem : "down",
    );
  }

  /**
   * Bring Play up in the background (daemon start, a dropped stream). Never
   * throws and never blocks the caller; the backoff applies.
   */
  ensureRunning(): void {
    if (this.starting) return;
    void this.connection(true).catch(() => undefined);
  }

  // ---- pairing ---------------------------------------------------------------

  /** The grant key: from disk, or by pairing once. */
  async grantKey(): Promise<PlayResult<Uint8Array>> {
    if (this.key) return { ok: true, value: this.key };
    try {
      const stored = JSON.parse(await readFile(this.options.keyFile, "utf8")) as { key?: unknown };
      const key = typeof stored.key === "string" ? decodeKey(stored.key) : undefined;
      if (key) {
        this.key = key;
        return { ok: true, value: key };
      }
    } catch {
      // Not paired yet.
    }
    return this.pair(false);
  }

  /**
   * Pair with Play. When Play says it is already paired and this side has no
   * key (lost data dir) or a key Play rejects (`bad_mac`), rotate: the service
   * token proves this is the same user, and the old key is then useless.
   */
  pair(rotate: boolean): Promise<PlayResult<Uint8Array>> {
    this.pairing ??= (async () => {
      try {
        let r = await this.call("POST", "/play/v1/pair", rotate ? { rotate: true } : {});
        if (!r.ok && r.status === 409 && !rotate)
          r = await this.call("POST", "/play/v1/pair", { rotate: true });
        if (!r.ok) return r.reason === "unavailable" ? r : fail("unpaired");
        const key =
          typeof (r.value as { key?: unknown })?.key === "string"
            ? decodeKey((r.value as { key: string }).key)
            : undefined;
        if (!key) return fail("unpaired", "EZ Coder Play sent a key Pew can't use.");
        await mkdir(dirname(this.options.keyFile), { recursive: true, mode: 0o700 });
        await writeFileAtomic(
          this.options.keyFile,
          `${JSON.stringify({ v: 1, key: Buffer.from(key).toString("hex"), pairedAt: new Date(this.now()).toISOString() })}\n`,
          0o600,
        );
        this.key = key;
        return { ok: true as const, value: key };
      } finally {
        this.pairing = undefined;
      }
    })();
    return this.pairing;
  }

  /** Forget the in-memory key and pair again (after Play said `bad_mac`). */
  async repair(): Promise<void> {
    this.key = undefined;
    await this.pair(true);
  }

  // ---- HTTP -------------------------------------------------------------------

  private async raw(
    info: ServiceInfo,
    method: "GET" | "POST",
    path: string,
    body: string | undefined,
    timeoutMs = this.options.timeoutMs ?? TIMEOUT_MS,
    accept = "application/json",
  ): Promise<{ ok: true; response: Response } | PlayFailure> {
    try {
      const response = await this.fetchImpl(`http://127.0.0.1:${info.port}${path}`, {
        method,
        headers: {
          "x-ez-token": info.token,
          accept,
          ...(body !== undefined ? { "content-type": "application/json" } : null),
        },
        ...(body !== undefined ? { body } : null),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      return { ok: true, response };
    } catch {
      return fail("unavailable");
    }
  }

  /** One JSON request against a healthy service. */
  async call(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    opts: { start?: boolean; waitMs?: number } = {},
  ): Promise<PlayResult<unknown> & { status?: number }> {
    const conn = await this.connection(opts.start ?? true, opts.waitMs ?? this.options.callWaitMs);
    if (!conn.ok) return conn;
    const text = body === undefined ? undefined : JSON.stringify(body);
    if (text !== undefined && Buffer.byteLength(text) > MAX_REQUEST_BYTES)
      return fail("refused", "That is too large to send to EZ Coder Play.");
    const sent = await this.raw(conn.value, method, path, text);
    if (!sent.ok) return sent;
    const { response } = sent;
    const json = await readJson(response, MAX_JSON_BYTES);
    if (response.ok)
      return json === undefined
        ? fail("error", SAY.error, response.status)
        : { ok: true, value: json };
    const reason =
      typeof (json as { error?: unknown } | undefined)?.error === "string"
        ? (json as { error: string }).error
        : undefined;
    if (response.status === 409 && reason && GRANT_REASONS.has(reason))
      return fail(reason as PlayReason, SAY[reason as PlayReason], 409);
    if (response.status === 404) return fail("not_found", SAY.not_found, 404);
    if (response.status === 409) return fail("refused", SAY.refused, 409);
    if (response.status === 401 || response.status === 403)
      return fail("refused", SAY.refused, response.status);
    return fail("error", SAY.error, response.status);
  }

  /** A POST carrying a grant; a `bad_mac` answer re-pairs so the next yes works. */
  async withGrant(
    path: string,
    body: { grant: Grant } & Record<string, unknown>,
  ): Promise<PlayResult<unknown>> {
    const r = await this.call("POST", path, body);
    if (!r.ok && r.reason === "bad_mac") await this.repair().catch(() => undefined);
    return r;
  }

  /** Raw bytes of one artifact, capped for a phone frame. */
  async artifact(
    artifactId: string,
    maxBytes = MAX_ARTIFACT_BYTES,
  ): Promise<PlayResult<{ bytes: Uint8Array; mimeType: string }>> {
    if (!/^[A-Za-z0-9_.:-]{1,120}$/.test(artifactId)) return fail("not_found");
    const conn = await this.connection();
    if (!conn.ok) return conn;
    const sent = await this.raw(
      conn.value,
      "GET",
      `/play/v1/artifacts/${encodeURIComponent(artifactId)}`,
      undefined,
      30_000,
      "*/*",
    );
    if (!sent.ok) return sent;
    const { response } = sent;
    if (response.status === 404) return fail("not_found", SAY.not_found, 404);
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return fail("error", SAY.error, response.status);
    }
    const bytes = await readCapped(response, maxBytes);
    if (!bytes) return fail("refused", "That file is too large to send to the phone.");
    return {
      ok: true,
      value: {
        bytes,
        mimeType:
          response.headers.get("content-type")?.split(";")[0]?.trim() || "application/octet-stream",
      },
    };
  }

  /**
   * Follow Play's event stream from `after`, calling `onEvent` with each raw
   * event in order until the stream ends, fails or `signal` aborts. Resolves
   * when it stops; the caller reconnects.
   */
  async stream(
    after: number,
    onEvent: (raw: unknown) => void,
    signal: AbortSignal,
  ): Promise<PlayResult<void>> {
    // Following is passive: it never starts the service; only an operator act does.
    const conn = await this.connection(false);
    if (!conn.ok) return conn;
    let response: Response;
    try {
      response = await this.fetchImpl(
        `http://127.0.0.1:${conn.value.port}/play/v1/events?after=${after}`,
        {
          method: "GET",
          headers: { "x-ez-token": conn.value.token, accept: "text/event-stream" },
          redirect: "error",
          signal,
        },
      );
    } catch {
      return fail("unavailable");
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => undefined);
      return fail("error", SAY.error, response.status);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        if (buffer.length > MAX_JSON_BYTES) return fail("error");
        let cut: number;
        while ((cut = buffer.search(/\r?\n\r?\n/)) >= 0) {
          const block = buffer.slice(0, cut);
          buffer = buffer.slice(cut).replace(/^\r?\n\r?\n/, "");
          const data = block
            .split(/\r?\n/)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).replace(/^ /, ""))
            .join("\n");
          if (!data) continue;
          try {
            onEvent(JSON.parse(data));
          } catch {
            // One malformed frame is skipped; the cursor reconciles the rest.
          }
        }
      }
    } catch {
      // Aborted or dropped: the caller reconnects from its cursor.
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    return { ok: true, value: undefined };
  }
}

async function readCapped(response: Response, max: number): Promise<Uint8Array | undefined> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

async function readJson(response: Response, max: number): Promise<unknown> {
  const bytes = await readCapped(response, max);
  if (!bytes) return undefined;
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
}
