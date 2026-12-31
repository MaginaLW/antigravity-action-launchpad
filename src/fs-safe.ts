import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const RETRYABLE_FS_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const LOCK_STALE_MS = 5_000;
const LOCK_MAX_ATTEMPTS = 25;
const RENAME_MAX_ATTEMPTS = 8;

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

export function sleepSync(ms: number): void {
  if (ms <= 0) return;
  try {
    Atomics.wait(SLEEP_BUF, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // Fallback busy wait only if Atomics.wait unavailable
    }
  }
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    // EPERM means the process exists but belongs to another user/privilege level
    return String(err?.code || "") === "EPERM";
  }
}

export function renameWithRetry(src: string, dst: string): boolean {
  for (let attempt = 0; attempt < RENAME_MAX_ATTEMPTS; attempt++) {
    try {
      fs.renameSync(src, dst);
      return true;
    } catch (err: any) {
      const code = String(err?.code || "");
      if (!RETRYABLE_FS_CODES.has(code) || attempt === RENAME_MAX_ATTEMPTS - 1) {
        return false;
      }
      sleepSync(5 * (attempt + 1));
    }
  }
  return false;
}

export function unlinkSafe(target: string): void {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      fs.unlinkSync(target);
      return;
    } catch (err: any) {
      const code = String(err?.code || "");
      if (code === "ENOENT" || !RETRYABLE_FS_CODES.has(code)) return;
      sleepSync(5 * (attempt + 1));
    }
  }
}

export function readFileTextWithRetry(
  filePath: string,
  maxBytes: number
): string | null {
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      if (!fs.existsSync(filePath)) return null;
      const st = fs.statSync(filePath);
      if (!st.isFile() || st.size > maxBytes) return null;
      return fs.readFileSync(filePath, "utf8");
    } catch (err: any) {
      const code = String(err?.code || "");
      if (code === "ENOENT") return null;
      if (!RETRYABLE_FS_CODES.has(code) || attempt === 5) return null;
      sleepSync(5 * (attempt + 1));
    }
  }
  return null;
}

function parseLockMeta(raw: string | null): { pid: number; token: string; ts: number } | null {
  if (!raw) return null;
  const parts = raw.trim().split(":");
  if (parts.length < 3) return null;
  const pid = Number(parts[0]);
  const token = parts[1];
  const ts = Number(parts[2]);
  if (!Number.isInteger(pid) || !token || !Number.isFinite(ts)) return null;
  return { pid, token, ts };
}

function verifyLockOwnership(lockPath: string, expectedContent: string): boolean {
  const raw = readFileTextWithRetry(lockPath, 256);
  return raw !== null && raw.trim() === expectedContent;
}

function acquireLock(
  lockPath: string,
  options: { staleMs?: number; maxAttempts?: number } = {}
): string | null {
  const staleMs = options.staleMs ?? LOCK_STALE_MS;
  const maxAttempts = options.maxAttempts ?? LOCK_MAX_ATTEMPTS;
  const dir = path.dirname(lockPath);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    return null;
  }
  const ownerContent = `${process.pid}:${randomUUID()}:${Date.now()}`;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      fs.writeFileSync(lockPath, ownerContent, {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
      return ownerContent;
    } catch (err: any) {
      const code = String(err?.code || "");
      if (code === "EEXIST") {
        try {
          const st = fs.statSync(lockPath);
          const age = Date.now() - st.mtimeMs;
          if (age > staleMs) {
            const meta = parseLockMeta(readFileTextWithRetry(lockPath, 256));
            // Ownership-safe reclamation: NEVER reclaim while owner PID is still alive!
            if (!meta || !isPidAlive(meta.pid)) {
              unlinkSafe(lockPath);
              continue;
            }
          }
        } catch {
          // Lock vanished between stat and read; retry immediately
        }
        sleepSync(4 + Math.min(20, attempt * 2));
        continue;
      }
      if (RETRYABLE_FS_CODES.has(code)) {
        sleepSync(5 + attempt * 2);
        continue;
      }
      return null;
    }
  }
  return null;
}

/**
 * Serialized cross-process atomic JSON read-modify-write transaction safe on Windows NTFS.
 * Enforces ownership-safe lock acquisition (never reclaims a live owner PID) and verifies lock
 * ownership before both rename commit and lock cleanup.
 */
export function atomicModifyJsonFile<T>(
  filePath: string,
  maxBytes: number,
  parseFn: (raw: string | null) => T,
  mutateFn: (current: T) => { next: T; shouldWrite: boolean },
  options: { staleMs?: number; maxAttempts?: number } = {}
): { ok: boolean; value: T; wrote: boolean } {
  const lockPath = `${filePath}.lock`;
  const ownerContent = acquireLock(lockPath, options);
  if (!ownerContent) {
    const fallback = parseFn(readFileTextWithRetry(filePath, maxBytes));
    return { ok: false, value: fallback, wrote: false };
  }
  let tmpPath: string | null = null;
  try {
    const raw = readFileTextWithRetry(filePath, maxBytes);
    const current = parseFn(raw);
    const { next, shouldWrite } = mutateFn(current);
    if (!shouldWrite) {
      return { ok: true, value: next, wrote: false };
    }
    tmpPath = `${filePath}.${randomUUID()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(next), {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    // Guard against split-brain commit if lock ownership was somehow lost
    if (!verifyLockOwnership(lockPath, ownerContent)) {
      unlinkSafe(tmpPath);
      tmpPath = null;
      return { ok: false, value: current, wrote: false };
    }
    const renamed = renameWithRetry(tmpPath, filePath);
    if (!renamed) {
      unlinkSafe(tmpPath);
      tmpPath = null;
      return { ok: false, value: current, wrote: false };
    }
    tmpPath = null;
    return { ok: true, value: next, wrote: true };
  } catch {
    if (tmpPath) unlinkSafe(tmpPath);
    return { ok: false, value: parseFn(null), wrote: false };
  } finally {
    if (verifyLockOwnership(lockPath, ownerContent)) {
      unlinkSafe(lockPath);
    }
  }
}

export function resolvePluginDataDirStrict(
  env: NodeJS.ProcessEnv = process.env,
  cliDataDir?: string
): string | null {
  for (const raw of [cliDataDir, env.PLUGIN_DATA]) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.includes("${PLUGIN_DATA}")) continue;
    return trimmed;
  }
  return null;
}

export function canonicalPath(p: string): string {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}
