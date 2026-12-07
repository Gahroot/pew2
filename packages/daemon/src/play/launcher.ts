/**
 * How Pew starts EZ Coder's Play service when nothing is running.
 *
 * Order (absolute paths only, never a bare name handed to a shell):
 *  1. `PEW2_EZCODER_BIN`, then every `ezcoder` on PATH, then the places a
 *     user-level install lands (`~/.nvm/versions/node/<v>/bin` newest first,
 *     `/opt/homebrew/bin`, `/usr/local/bin`, `~/.bun/bin`, `~/.local/bin`).
 *     The first whose `--version` is at least `MIN_PLAY_VERSION` runs
 *     `ezcoder play-service start --detach`.
 *  2. macOS only: the EZ Coder desktop app's bundled runtime, launched exactly
 *     as the app's own `play_service.rs` does — `<app>/Contents/MacOS/eznode
 *     <app>/Contents/Resources/sidecar/app-sidecar.mjs`, cwd = home, env
 *     `GG_APP_PORT=0 GG_APP_TOKEN=<fresh> EZ_PLAY_SERVICE=1
 *     EZ_PLAY_APP_VERSION=<bundle version>`, stdio appended to
 *     `<play dir>/service.log`, its own process group. Used only when its
 *     sidecar knows the persistent mode (mentions `EZ_PLAY_SERVICE`).
 *  3. Otherwise a reason the operator can act on: not installed, or needs
 *     updating.
 *
 * Pew's own `PEW2_*` variables (the relay pairing token among them) are never
 * passed on: Play's coders inherit that environment.
 */
import { spawn as nodeSpawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import nodePath, { dirname } from "node:path";

/** Path rules of the platform being resolved for (tests resolve for another OS than the host). */
const pathFor = (platform: NodeJS.Platform) =>
  platform === "win32" ? nodePath.win32 : nodePath.posix;

/** The first EZ Coder release with `ezcoder play-service` and `/play/v1`. The one place this lives. */
export const MIN_PLAY_VERSION = "6.3.0";

/** Numeric dotted compare of the first three parts; anything non-numeric counts as 0. */
export function compareVersions(a: string, b: string): number {
  const parts = (v: string) =>
    (/(\d+(?:\.\d+){0,2})/.exec(v)?.[1] ?? "0")
      .split(".")
      .map((p) => Number(p) || 0)
      .concat([0, 0, 0])
      .slice(0, 3);
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! < y[i]! ? -1 : 1;
  return 0;
}

/** A dotted version found in `text`, or undefined. */
export function parseVersion(text: string | undefined): string | undefined {
  return text ? /\b(\d+\.\d+\.\d+)\b/.exec(text)?.[1] : undefined;
}

export type LaunchSpec =
  | { kind: "cli"; command: string; args: string[]; env: NodeJS.ProcessEnv; version: string }
  | {
      kind: "app";
      command: string;
      args: string[];
      env: NodeJS.ProcessEnv;
      cwd: string;
      logFile: string;
      appVersion: string;
    };

export type Resolution =
  | { ok: true; spec: LaunchSpec }
  | { ok: false; problem: "not_installed" | "outdated"; found?: string };

export interface LauncherDeps {
  env: NodeJS.ProcessEnv;
  home: string;
  platform: NodeJS.Platform;
  /** Where Play keeps service.json; the app launch logs to `service.log` here. */
  playDir: string;
  minVersion?: string;
  /** An executable regular file? */
  isExecutable: (path: string) => Promise<boolean>;
  listDir: (path: string) => Promise<string[]>;
  readText: (path: string) => Promise<string | undefined>;
  /** `<bin> --version` output (first line is enough), undefined when it fails. */
  probeVersion: (bin: string, env: NodeJS.ProcessEnv) => Promise<string | undefined>;
  /** Start what `resolve` chose; resolves once the launch is under way (or over). */
  run: (spec: LaunchSpec) => Promise<void>;
  token?: () => string;
}

const BIN_NAMES = (platform: NodeJS.Platform) =>
  platform === "win32" ? ["ezcoder.cmd", "ezcoder.exe", "ezcoder"] : ["ezcoder"];

/** Pew's environment minus its own secrets, with `binDir` first on PATH so `#!/usr/bin/env node` finds its sibling. */
export function childEnv(
  env: NodeJS.ProcessEnv,
  binDir?: string,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) if (!k.startsWith("PEW2_")) out[k] = v;
  if (binDir) {
    const key = Object.keys(out).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
    out[key] = [binDir, out[key]].filter(Boolean).join(pathFor(platform).delimiter);
  }
  return out;
}

/** Every distinct absolute `ezcoder` candidate, in priority order. */
export async function ezcoderCandidates(deps: LauncherDeps): Promise<string[]> {
  const { env, home, platform } = deps;
  const P = pathFor(platform);
  const delimiter = P.delimiter;
  const isAbsolute = (p: string) => P.isAbsolute(p);
  const join = (...parts: string[]) => P.join(...parts);
  const names = BIN_NAMES(platform);
  const out: string[] = [];
  const add = async (path: string) => {
    if (!isAbsolute(path) || out.includes(path)) return;
    if (await deps.isExecutable(path)) out.push(path);
  };
  const inDir = async (dir: string) => {
    if (!isAbsolute(dir)) return;
    for (const name of names) await add(join(dir, name));
  };
  const explicit = env.PEW2_EZCODER_BIN?.trim();
  if (explicit) {
    if (isAbsolute(explicit)) await add(explicit);
    else
      for (const dir of (env.PATH ?? env.Path ?? "").split(delimiter))
        if (dir && isAbsolute(dir)) await add(join(dir, explicit));
  }
  for (const dir of (env.PATH ?? env.Path ?? "").split(delimiter)) if (dir) await inDir(dir);
  const nvm = join(home, ".nvm", "versions", "node");
  const nodes = (await deps.listDir(nvm)).sort((a, b) => compareVersions(b, a));
  for (const v of nodes) await inDir(join(nvm, v, "bin"));
  for (const dir of [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    join(home, ".bun", "bin"),
    join(home, ".local", "bin"),
  ])
    await inDir(dir);
  return out;
}

/** The desktop app's bundled runtime, when it can run the persistent service. */
async function appBundle(
  deps: LauncherDeps,
): Promise<{ ok: true; spec: LaunchSpec } | { ok: false; present: boolean }> {
  if (deps.platform !== "darwin") return { ok: false, present: false };
  const P = pathFor(deps.platform);
  const join = (...parts: string[]) => P.join(...parts);
  let present = false;
  for (const app of [
    "/Applications/EZ Coder.app",
    join(deps.home, "Applications", "EZ Coder.app"),
  ]) {
    const node = join(app, "Contents", "MacOS", "eznode");
    const script = join(app, "Contents", "Resources", "sidecar", "app-sidecar.mjs");
    if (!(await deps.isExecutable(node))) continue;
    const sidecar = await deps.readText(script);
    if (sidecar === undefined) continue;
    present = true;
    // An app from before the persistent service would run a per-launch
    // sidecar that dies with nothing listening for it.
    if (!sidecar.includes("EZ_PLAY_SERVICE")) continue;
    const plist = (await deps.readText(join(app, "Contents", "Info.plist"))) ?? "";
    const appVersion =
      /<key>CFBundleShortVersionString<\/key>\s*<string>([0-9A-Za-z.+-]{1,40})<\/string>/.exec(
        plist,
      )?.[1] ?? "0.0.0";
    return {
      ok: true,
      spec: {
        kind: "app",
        command: node,
        args: [script],
        cwd: deps.home,
        logFile: join(deps.playDir, "service.log"),
        appVersion,
        env: {
          ...childEnv(deps.env),
          GG_APP_PORT: "0",
          GG_APP_TOKEN: (deps.token ?? randomUUID)(),
          EZ_PLAY_SERVICE: "1",
          EZ_PLAY_APP_VERSION: appVersion,
        },
      },
    };
  }
  return { ok: false, present };
}

/** What would start Play on this machine, or why nothing can. */
export async function resolveLauncher(deps: LauncherDeps): Promise<Resolution> {
  const min = deps.minVersion ?? MIN_PLAY_VERSION;
  let found: string | undefined;
  for (const bin of await ezcoderCandidates(deps)) {
    const env = childEnv(deps.env, pathFor(deps.platform).dirname(bin), deps.platform);
    const version = parseVersion(await deps.probeVersion(bin, env));
    if (!version) continue;
    if (compareVersions(version, min) >= 0)
      return {
        ok: true,
        spec: {
          kind: "cli",
          command: bin,
          args: ["play-service", "start", "--detach"],
          env,
          version,
        },
      };
    found ??= version;
  }
  const app = await appBundle(deps);
  if (app.ok) return app;
  if (found || app.present)
    return { ok: false, problem: "outdated", ...(found ? { found } : null) };
  return { ok: false, problem: "not_installed" };
}

/** `startService` for `PlayClient`: resolve, then launch; the problem when nothing can. */
export function launcherStart(
  deps: LauncherDeps,
  log: (line: string) => void = () => undefined,
): () => Promise<{ ok: false; problem: "not_installed" | "outdated" } | undefined> {
  return async () => {
    const r = await resolveLauncher(deps);
    if (!r.ok) {
      log(
        `[play] can't start Play: ${r.problem === "outdated" ? `EZ Coder ${r.found ?? "app"} is older than ${deps.minVersion ?? MIN_PLAY_VERSION}` : "EZ Coder isn't installed"}`,
      );
      return { ok: false, problem: r.problem };
    }
    log(
      `[play] starting Play via ${r.spec.kind === "cli" ? `${r.spec.command} ${r.spec.version}` : `EZ Coder.app ${r.spec.appVersion}`}`,
    );
    await deps.run(r.spec);
    return undefined;
  };
}

// ---- the real machine -----------------------------------------------------------

const VERSION_TIMEOUT_MS = 5_000;
const CLI_START_WAIT_MS = 60_000;

export function realLauncherDeps(
  env: NodeJS.ProcessEnv,
  playDir: string,
  minVersion?: string,
): LauncherDeps {
  return {
    env,
    home: homedir(),
    platform: process.platform,
    playDir,
    ...(minVersion ? { minVersion } : null),
    async isExecutable(path) {
      try {
        const s = await stat(path);
        return s.isFile() && (process.platform === "win32" || (s.mode & 0o111) !== 0);
      } catch {
        return false;
      }
    },
    async listDir(path) {
      try {
        return await readdir(path);
      } catch {
        return [];
      }
    },
    async readText(path) {
      try {
        return await readFile(path, "utf8");
      } catch {
        return undefined;
      }
    },
    probeVersion: (bin, childEnvironment) =>
      new Promise((resolve) => {
        let out = "";
        let child;
        try {
          child = nodeSpawn(bin, ["--version"], {
            env: childEnvironment,
            stdio: ["ignore", "pipe", "ignore"],
            windowsHide: true,
            shell: process.platform === "win32" && /\.cmd$/i.test(bin),
          });
        } catch {
          resolve(undefined);
          return;
        }
        const timer = setTimeout(() => {
          child.kill();
          resolve(undefined);
        }, VERSION_TIMEOUT_MS);
        timer.unref?.();
        child.stdout?.on("data", (d: Buffer) => {
          if (out.length < 4096) out += d.toString("utf8");
        });
        // Both listeners, or an unresolvable command kills the daemon (CLAUDE.md).
        child.once("error", () => {
          clearTimeout(timer);
          resolve(undefined);
        });
        child.once("spawn", () => undefined);
        child.once("exit", (code) => {
          clearTimeout(timer);
          resolve(code === 0 ? out : undefined);
        });
      }),
    run: (spec) =>
      new Promise<void>((resolve) => {
        let child;
        let fd: number | undefined;
        try {
          if (spec.kind === "app") {
            mkdirSync(dirname(spec.logFile), { recursive: true, mode: 0o700 });
            fd = openSync(spec.logFile, "a", 0o600);
          }
          child = nodeSpawn(spec.command, spec.args, {
            env: spec.env,
            ...(spec.kind === "app" ? { cwd: spec.cwd } : null),
            stdio: fd === undefined ? "ignore" : ["ignore", fd, fd],
            detached: true,
            windowsHide: true,
            shell: process.platform === "win32" && /\.cmd$/i.test(spec.command),
          });
        } catch {
          resolve();
          return;
        } finally {
          if (fd !== undefined) closeSync(fd);
        }
        child.once("error", () => resolve());
        child.once("spawn", () => {
          // The app's sidecar is the service itself: it never exits on its own.
          if (spec.kind === "app") resolve();
        });
        // `play-service start --detach` exits once the service is healthy.
        child.once("exit", () => resolve());
        const timer = setTimeout(() => resolve(), CLI_START_WAIT_MS);
        timer.unref?.();
        child.unref();
      }),
  };
}
