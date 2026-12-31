import fs from "node:fs";
import path from "node:path";
import { renameWithRetry, resolvePluginDataDirStrict } from "./fs-safe.ts";

const MAX_TELEMETRY_BYTES = 2 * 1024 * 1024;
const ALLOWED_MODES = new Set(["pills", "approval"]);
const ALLOWED_REMAINING = new Set(["done", "trivial", "blocked", "single", "multi_step", "unknown"]);
const ALLOWED_PARALLEL = new Set(["none", "independent", "multi_wave", "unknown"]);
const ALLOWED_DECISIONS = new Set([
  "none",
  "loop",
  "swarm",
  "combined_loop_swarm",
  "model_extracted",
]);

export interface TelemetryEvent {
  ts: string;
  event: "deck_call" | "orchestration_dismissed";
  sessionHash: string;
  mode?: "pills" | "approval";
  hasTaskState?: boolean;
  remaining?: string;
  parallel?: string;
  userTurns?: number | null;
  protectedRepo?: boolean;
  rawEligibleLoop?: boolean;
  rawEligibleSwarm?: boolean;
  decision?: string;
  suppressedReason?: string | null;
  returnedOrchestration?: boolean;
  latencyMs?: number;
  goalFingerprint?: string;
}

export function resolvePluginDataDir(
  env: NodeJS.ProcessEnv = process.env,
  cliDataDir?: string
): string | null {
  return resolvePluginDataDirStrict(env, cliDataDir);
}

export function resolveTelemetryPath(
  env: NodeJS.ProcessEnv = process.env,
  cliDataDir?: string
): string | null {
  if (env.ACTION_LAUNCHPAD_DISABLE_TELEMETRY === "1") {
    return null;
  }
  const explicit =
    typeof env.ACTION_LAUNCHPAD_TELEMETRY_PATH === "string"
      ? env.ACTION_LAUNCHPAD_TELEMETRY_PATH.trim()
      : "";
  if (explicit) return explicit;
  const dataDir = resolvePluginDataDirStrict(env, cliDataDir);
  if (!dataDir) return null;
  return path.join(dataDir, "telemetry.jsonl");
}

/**
 * Append one strictly sanitized, allowlisted, non-blocking telemetry record.
 * Never throws, never blocks card rendering, never falls back to shared /tmp or workspace,
 * and never accepts raw prose, file paths, or repository names.
 */
export function recordTelemetry(
  entry: Omit<TelemetryEvent, "ts">,
  options: { env?: NodeJS.ProcessEnv; cliDataDir?: string } = {}
): boolean {
  const env = options.env ?? process.env;
  const target = resolveTelemetryPath(env, options.cliDataDir);
  if (!target) return false;

  const safeSession =
    String(entry.sessionHash || "standalone")
      .replace(/[^a-zA-Z0-9_-]/g, "")
      .slice(0, 32) || "standalone";

  const safeRecord: TelemetryEvent = {
    ts: new Date().toISOString(),
    event: entry.event === "orchestration_dismissed" ? "orchestration_dismissed" : "deck_call",
    sessionHash: safeSession,
    ...(entry.mode && ALLOWED_MODES.has(entry.mode) ? { mode: entry.mode } : {}),
    ...(typeof entry.hasTaskState === "boolean" ? { hasTaskState: entry.hasTaskState } : {}),
    ...(entry.remaining && ALLOWED_REMAINING.has(entry.remaining)
      ? { remaining: entry.remaining }
      : {}),
    ...(entry.parallel && ALLOWED_PARALLEL.has(entry.parallel)
      ? { parallel: entry.parallel }
      : {}),
    ...(entry.userTurns === null || (typeof entry.userTurns === "number" && Number.isFinite(entry.userTurns) && entry.userTurns >= 0)
      ? { userTurns: entry.userTurns }
      : {}),
    ...(typeof entry.protectedRepo === "boolean" ? { protectedRepo: entry.protectedRepo } : {}),
    ...(typeof entry.rawEligibleLoop === "boolean" ? { rawEligibleLoop: entry.rawEligibleLoop } : {}),
    ...(typeof entry.rawEligibleSwarm === "boolean" ? { rawEligibleSwarm: entry.rawEligibleSwarm } : {}),
    ...(entry.decision && ALLOWED_DECISIONS.has(entry.decision)
      ? { decision: entry.decision }
      : {}),
    ...(entry.suppressedReason !== undefined
      ? {
          suppressedReason: entry.suppressedReason
            ? String(entry.suppressedReason).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32)
            : null,
        }
      : {}),
    ...(typeof entry.returnedOrchestration === "boolean"
      ? { returnedOrchestration: entry.returnedOrchestration }
      : {}),
    ...(typeof entry.latencyMs === "number" && Number.isFinite(entry.latencyMs) && entry.latencyMs >= 0
      ? { latencyMs: Math.round(entry.latencyMs * 10) / 10 }
      : {}),
    ...(entry.goalFingerprint
      ? {
          goalFingerprint: String(entry.goalFingerprint)
            .replace(/[^a-zA-Z0-9_-]/g, "")
            .slice(0, 32),
        }
      : {}),
  };

  try {
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    if (fs.existsSync(target)) {
      const st = fs.statSync(target);
      if (st.isFile() && st.size >= MAX_TELEMETRY_BYTES) {
        const rotated = `${target}.1`;
        // Best-effort rotation; if locked on Windows, keep appending instead of wiping history
        renameWithRetry(target, rotated);
      }
    }
    fs.appendFileSync(target, `${JSON.stringify(safeRecord)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    return true;
  } catch {
    return false;
  }
}
