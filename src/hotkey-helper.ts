import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface HotkeyGateOptions {
  platform?: string;
  env?: NodeJS.ProcessEnv;
  dataDir?: string | null;
  scriptPath?: string | null;
}

export interface HotkeyGateResult {
  enabled: boolean;
  reason: string;
}

export interface StartHotkeyHelperOptions {
  pluginRoot: string;
  dataDir: string | null;
  env?: NodeJS.ProcessEnv;
  platform?: string;
  targetProcess?: string;
  exitWhenTargetGoneSec?: number;
  pythonwExecutable?: string;
}

export interface HotkeyHelperHandle {
  started: boolean;
  reason: string;
  child: ChildProcess | null;
  stateDir: string | null;
  stop: () => void;
}

export function resolveHotkeyScriptPath(pluginRoot: string): string | null {
  if (!pluginRoot) return null;
  const candidate = path.join(pluginRoot, "scripts", "antigravity_loop_hotkey.py");
  return fs.existsSync(candidate) ? candidate : null;
}

export function shouldStartWindowsHotkeyHelper(
  opts: HotkeyGateOptions
): HotkeyGateResult {
  const platform = opts.platform ?? process.platform;
  if (platform !== "win32") {
    return { enabled: false, reason: "non_win32" };
  }
  const env = opts.env ?? process.env;
  if (env.ACTION_LAUNCHPAD_DISABLE_HOTKEY === "1") {
    return { enabled: false, reason: "disabled_by_env" };
  }
  if (!opts.dataDir || !opts.dataDir.trim()) {
    return { enabled: false, reason: "no_data_dir" };
  }
  if (!opts.scriptPath || !fs.existsSync(opts.scriptPath)) {
    return { enabled: false, reason: "script_missing" };
  }
  return { enabled: true, reason: "ok" };
}

export function startWindowsHotkeyHelper(
  opts: StartHotkeyHelperOptions
): HotkeyHelperHandle {
  const scriptPath = resolveHotkeyScriptPath(opts.pluginRoot);
  const gate = shouldStartWindowsHotkeyHelper({
    platform: opts.platform,
    env: opts.env,
    dataDir: opts.dataDir,
    scriptPath,
  });
  if (!gate.enabled || !scriptPath || !opts.dataDir) {
    return {
      started: false,
      reason: gate.reason,
      child: null,
      stateDir: null,
      stop: () => {},
    };
  }

  const stateDir = path.join(opts.dataDir, "hotkey");
  const targetProcess = opts.targetProcess ?? "Antigravity.exe";
  const exitWhenTargetGoneSec = opts.exitWhenTargetGoneSec ?? 5;
  const executable = opts.pythonwExecutable ?? "pythonw.exe";
  const instanceId = crypto.randomBytes(12).toString("hex");

  const args = [
    "-B",
    scriptPath,
    "--target-process",
    targetProcess,
    "--state-dir",
    stateDir,
    "--instance-id",
    instanceId,
    "--exit-on-stdin-eof",
  ];
  if (exitWhenTargetGoneSec > 0) {
    args.push("--exit-when-target-gone", String(exitWhenTargetGoneSec));
  }

  let child: ChildProcess | null = null;
  try {
    child = spawn(executable, args, {
      cwd: path.dirname(scriptPath),
      env: opts.env ?? process.env,
      stdio: ["pipe", "ignore", "ignore"],
      windowsHide: true,
      detached: false,
    });
  } catch {
    return {
      started: false,
      reason: "spawn_threw",
      child: null,
      stateDir,
      stop: () => {},
    };
  }

  // Never let missing pythonw.exe or pipe EPIPE crash the MCP server or pollute stdout.
  child.once("error", (err) => {
    console.error("[hotkey-helper] spawn failed:", err.message);
  });
  child.stdin?.on("error", () => {});
  child.unref();
  (child.stdin as unknown as { unref?: () => void } | null)?.unref?.();

  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    try {
      if (child?.stdin && !child.stdin.destroyed && !child.stdin.writableEnded) {
        child.stdin.end();
      }
    } catch {
      // Best-effort graceful EOF shutdown
    }
  };

  return {
    started: true,
    reason: "ok",
    child,
    stateDir,
    stop,
  };
}
