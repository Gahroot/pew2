import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthStore } from "./authStore.js";
import { PlayClient, PROBLEM_SAY } from "./client.js";
import { FakePlay } from "./fakePlay.js";
import {
  compareVersions,
  launcherStart,
  MIN_PLAY_VERSION,
  resolveLauncher,
  type LauncherDeps,
  type LaunchSpec,
} from "./launcher.js";
import { PlayWatcher } from "./sync.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

const HOME = "/Users/op";
const APP = "/Applications/EZ Coder.app";
const PLIST = `<plist><dict><key>CFBundleShortVersionString</key>\n<string>0.150.0</string></dict></plist>`;

/** A machine described by a table: executables with their `--version`, dirs, files. */
function machine(opts: {
  bins?: Record<string, string>;
  dirs?: Record<string, string[]>;
  files?: Record<string, string>;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}) {
  const probes: string[] = [];
  const runs: LaunchSpec[] = [];
  const deps: LauncherDeps = {
    env: { PATH: "/usr/bin:/bin", PEW2_TOKEN: "secret-relay-token", ...opts.env },
    home: HOME,
    platform: opts.platform ?? "darwin",
    playDir: `${HOME}/.ezcoder/play`,
    isExecutable: async (p) =>
      p in (opts.bins ?? {}) ||
      (p === `${APP}/Contents/MacOS/eznode` &&
        !!opts.files?.[`${APP}/Contents/Resources/sidecar/app-sidecar.mjs`]),
    listDir: async (p) => opts.dirs?.[p] ?? [],
    readText: async (p) => opts.files?.[p],
    probeVersion: async (bin) => {
      probes.push(bin);
      return opts.bins?.[bin];
    },
    run: async (spec) => {
      runs.push(spec);
    },
    token: () => "fresh-token",
  };
  return { deps, probes, runs };
}

test("MIN_PLAY_VERSION is 6.3.0 and versions compare numerically", () => {
  expect(MIN_PLAY_VERSION).toBe("6.3.0");
  expect(compareVersions("6.10.0", "6.3.0")).toBe(1);
  expect(compareVersions("v6.3.0", "6.3.0")).toBe(0);
  expect(compareVersions("6.2.9", "6.3.0")).toBe(-1);
});

test("an override comes first, then PATH, then nvm (newest node first) and the known dirs; old ones are skipped", async () => {
  const { deps, probes } = machine({
    env: { PATH: "/usr/bin:relative/bin:/opt/homebrew/bin" },
    bins: {
      "/opt/homebrew/bin/ezcoder": "5.11.0",
      [`${HOME}/.nvm/versions/node/v24.19.0/bin/ezcoder`]: "ezcoder 6.3.1\n",
      [`${HOME}/.nvm/versions/node/v20.1.0/bin/ezcoder`]: "6.4.0",
    },
    dirs: { [`${HOME}/.nvm/versions/node`]: ["v20.1.0", "v24.19.0"] },
  });
  const r = await resolveLauncher(deps);
  expect(r).toMatchObject({
    ok: true,
    spec: {
      kind: "cli",
      command: `${HOME}/.nvm/versions/node/v24.19.0/bin/ezcoder`,
      args: ["play-service", "start", "--detach"],
      version: "6.3.1",
    },
  });
  // Homebrew (on PATH) was looked at first and refused as too old; the newest node wins over v20.
  expect(probes).toEqual([
    "/opt/homebrew/bin/ezcoder",
    `${HOME}/.nvm/versions/node/v24.19.0/bin/ezcoder`,
  ]);
  if (r.ok) {
    // Pew's own secrets are never handed to Play, and the bin's dir leads PATH.
    expect(r.spec.env.PEW2_TOKEN).toBeUndefined();
    expect(r.spec.env.PATH?.split(":")[0]).toBe(`${HOME}/.nvm/versions/node/v24.19.0/bin`);
  }
});

test("PEW2_EZCODER_BIN is tried first, and only absolute paths are ever used", async () => {
  const { deps, probes } = machine({
    env: { PEW2_EZCODER_BIN: "/opt/ez/bin/ezcoder", PATH: "/usr/local/bin" },
    bins: { "/opt/ez/bin/ezcoder": "6.3.0", "/usr/local/bin/ezcoder": "7.0.0" },
  });
  const r = await resolveLauncher(deps);
  expect(r.ok && r.spec.command).toBe("/opt/ez/bin/ezcoder");
  expect(probes).toEqual(["/opt/ez/bin/ezcoder"]);
});

test("falls back to the desktop app's bundled runtime, launched like the app launches it", async () => {
  const { deps, runs } = machine({
    bins: { "/opt/homebrew/bin/ezcoder": "6.2.0" },
    files: {
      [`${APP}/Contents/Resources/sidecar/app-sidecar.mjs`]: "...process.env.EZ_PLAY_SERVICE...",
      [`${APP}/Contents/Info.plist`]: PLIST,
    },
  });
  const start = launcherStart(deps);
  expect(await start()).toBeUndefined();
  expect(runs).toHaveLength(1);
  const spec = runs[0]!;
  expect(spec).toMatchObject({
    kind: "app",
    command: `${APP}/Contents/MacOS/eznode`,
    args: [`${APP}/Contents/Resources/sidecar/app-sidecar.mjs`],
    cwd: HOME,
    logFile: `${HOME}/.ezcoder/play/service.log`,
    appVersion: "0.150.0",
    env: {
      GG_APP_PORT: "0",
      GG_APP_TOKEN: "fresh-token",
      EZ_PLAY_SERVICE: "1",
      EZ_PLAY_APP_VERSION: "0.150.0",
    },
  });
  expect(spec.env.PEW2_TOKEN).toBeUndefined();
});

test("an app without the persistent service, or only old CLIs, means 'needs updating'", async () => {
  const oldApp = machine({
    files: { [`${APP}/Contents/Resources/sidecar/app-sidecar.mjs`]: "per-launch sidecar" },
  });
  expect(await resolveLauncher(oldApp.deps)).toEqual({ ok: false, problem: "outdated" });
  const oldCli = machine({ bins: { "/usr/local/bin/ezcoder": "6.2.0" } });
  expect(await resolveLauncher(oldCli.deps)).toEqual({
    ok: false,
    problem: "outdated",
    found: "6.2.0",
  });
  expect(await launcherStart(oldCli.deps)()).toEqual({ ok: false, problem: "outdated" });
  expect(oldCli.runs).toHaveLength(0);
});

test("nothing anywhere means 'not installed'; the app is never looked for off macOS", async () => {
  expect(await resolveLauncher(machine({}).deps)).toEqual({ ok: false, problem: "not_installed" });
  const linux = machine({
    platform: "linux",
    files: {
      [`${APP}/Contents/Resources/sidecar/app-sidecar.mjs`]: "EZ_PLAY_SERVICE",
    },
  });
  expect(await resolveLauncher(linux.deps)).toEqual({ ok: false, problem: "not_installed" });
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pew2-launch-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("client: distinct sentences for not installed, needs updating and starting", async () => {
  const dir = await tempDir();
  let clock = 1_000_000;
  const missing = new PlayClient({
    serviceFile: join(dir, "service.json"),
    keyFile: join(dir, "k.json"),
    now: () => clock,
    startService: async () => ({ ok: false, problem: "not_installed" }),
  });
  const r = await missing.connection();
  expect(r).toMatchObject({ ok: false, reason: "unavailable", say: PROBLEM_SAY.not_installed });
  expect(PROBLEM_SAY.not_installed).toContain("EZ Coder isn't installed");
  // Inside the backoff it keeps saying why, without trying again.
  clock += 1_000;
  expect(await missing.connection()).toMatchObject({ say: PROBLEM_SAY.not_installed });

  // A running Play older than the minimum: needs updating, and nothing is started over it.
  const fake = await new FakePlay().start();
  cleanup.push(() => fake.stop());
  fake.healthVersion = "6.2.0";
  fake.healthFeatures = []; // an old Play advertises no features
  await fake.writeServiceFile(join(dir, "service.json"));
  let spawns = 0;
  const old = new PlayClient({
    serviceFile: join(dir, "service.json"),
    keyFile: join(dir, "k.json"),
    startService: async () => {
      spawns++;
    },
  });
  expect(await old.connection()).toMatchObject({ ok: false, say: PROBLEM_SAY.outdated });
  expect(PROBLEM_SAY.outdated).toBe("EZ Coder needs updating to use Play.");
  expect(spawns).toBe(0);
  fake.healthVersion = "6.3.0";
  expect((await old.connection()).ok).toBe(true);
  // The EZ Coder app's bundled service reports 0.0.0 but advertises objectives: accepted.
  fake.healthVersion = "0.0.0";
  fake.healthFeatures = ["objectives", "requests", "artifacts.v2"];
  expect((await old.connection()).ok).toBe(true);
  fake.healthFeatures = [];
  expect(await old.connection()).toMatchObject({ ok: false, say: PROBLEM_SAY.outdated });
  fake.healthVersion = "6.3.0";
  expect((await old.connection()).ok).toBe(true);

  // A slow start: the caller hears "starting it" instead of waiting the whole launch.
  const slowDir = await tempDir();
  let release!: () => void;
  const slow = new PlayClient({
    serviceFile: join(slowDir, "service.json"),
    keyFile: join(slowDir, "k.json"),
    startService: () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  });
  const s = await slow.connection(true, 20);
  expect(s).toMatchObject({ ok: false, say: PROBLEM_SAY.starting });
  expect(PROBLEM_SAY.starting).toContain("Play isn't running — starting it");
  await fake.writeServiceFile(join(slowDir, "service.json"));
  release();
  expect((await slow.connection(true, 2_000)).ok).toBe(true);
});

test("watcher: keeps Play started from boot and reconnects after the service restarts", async () => {
  const dir = await tempDir();
  const serviceFile = join(dir, "service.json");
  let fake = await new FakePlay().start();
  cleanup.push(() => fake.stop());
  let spawns = 0;
  const client = new PlayClient({
    serviceFile,
    keyFile: join(dir, "k.json"),
    startService: async () => {
      spawns++;
      await fake.writeServiceFile(serviceFile);
    },
  });
  const auth = await AuthStore.open(join(dir, "auth.json"));
  const seen: number[] = [];
  const watcher = new PlayWatcher({
    client,
    auth,
    autostart: () => true,
    minRetryMs: 5,
    maxRetryMs: 20,
    onUpdate: (u) => seen.push(u.event.seq),
  });
  watcher.start();
  cleanup.push(async () => {
    await watcher.stop();
    await auth.flush();
  });
  const until = async (check: () => boolean) => {
    const deadline = Date.now() + 10_000;
    while (!check()) {
      if (Date.now() > deadline) throw new Error("timed out");
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  // Nothing was running: started once without anyone asking, and connected.
  await until(() => watcher.connected);
  expect(spawns).toBe(1);
  // The service dies; a new one comes up on another port: Pew starts it and follows it.
  await fake.stop();
  await rm(serviceFile);
  fake = await new FakePlay().start();
  await until(() => spawns === 2 && watcher.connected);
  fake.emit({ type: "objective.state", summary: "news", data: { state: "running" } });
  await until(() => seen.length > 0);
}, 20_000); // real sockets and a restart: allow for a loaded full-suite run
