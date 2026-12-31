import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HEAD_BYTES = 16384;
const TAIL_BYTES = 262144;
const MAX_ENTRIES = 32;
const MAX_CURSORS = 64;
const MAX_MEMBERS_BYTES = 1024 * 1024;
const MAX_STORE_BYTES = 512 * 1024;
const MAX_PRIVACY_BYTES = 64 * 1024;
const CONTEXT_RETENTION_MS = 60_000;
const LOCK_STALE_MS = 5_000;
const ACTIVE_LOOP_STALE_MS = 24 * 60 * 60 * 1000;
const RETRYABLE_FS_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

const AUTOMATION_MARKER_RE = /\[[A-Z0-9_-]*AUTOMATION\]/;
const LOOP_START_CMD_RE =
  /loop_driver\.py["']?\s+(?:init|set-goal|preflight|record-iter|criterion|heartbeat|rollover)\b/i;
const LOOP_STOP_ARG_RE =
  /--status\s+["']?(?:stopped|ready_to_stop|hard_stop)\b/i;
const LOOP_TERMINAL_JSON_RE =
  /"(?:status|decision)"\s*:\s*"(?:READY_TO_STOP|STOPPED|HARD_STOP|EXPIRED)"/;
const GENERIC_SENSITIVE_DIR_RE =
  /(?:^|[\\/])(?:\.ssh|\.gnupg|secrets?|credentials?|api[ _-]?keys?)(?:$|[\\/])/i;

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  if (ms <= 0) return;
  try {
    Atomics.wait(SLEEP_BUF, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return String(err?.code || "") === "EPERM";
  }
}

function unlinkSafe(target) {
  for (let i = 0; i < 4; i++) {
    try {
      fs.unlinkSync(target);
      return;
    } catch (err) {
      if (err?.code === "ENOENT" || !RETRYABLE_FS_CODES.has(String(err?.code || ""))) return;
      sleepSync(5 * (i + 1));
    }
  }
}

function renameWithRetry(src, dst) {
  for (let i = 0; i < 8; i++) {
    try {
      fs.renameSync(src, dst);
      return true;
    } catch (err) {
      if (!RETRYABLE_FS_CODES.has(String(err?.code || "")) || i === 7) return false;
      sleepSync(5 * (i + 1));
    }
  }
  return false;
}

function readLockSafe(lockPath) {
  try {
    return fs.readFileSync(lockPath, "utf8").trim();
  } catch {
    return null;
  }
}

function parseLockMeta(raw) {
  if (!raw) return null;
  const parts = raw.split(":");
  if (parts.length < 3) return null;
  const pid = Number(parts[0]);
  const token = parts[1];
  const ts = Number(parts[2]);
  if (!Number.isInteger(pid) || !token || !Number.isFinite(ts)) return null;
  return { pid, token, ts };
}

function atomicModifyJson(filePath, defaultFn, mutateFn) {
  const lockPath = `${filePath}.lock`;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  } catch {
    return false;
  }
  const ownerContent = `${process.pid}:${randomUUID()}:${Date.now()}`;
  let locked = false;
  for (let i = 0; i < 20; i++) {
    try {
      fs.writeFileSync(lockPath, ownerContent, {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
      locked = true;
      break;
    } catch (err) {
      const code = String(err?.code || "");
      if (code === "EEXIST") {
        try {
          const st = fs.statSync(lockPath);
          if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
            const meta = parseLockMeta(readLockSafe(lockPath));
            if (!meta || !isPidAlive(meta.pid)) {
              unlinkSafe(lockPath);
              continue;
            }
          }
        } catch {
          // Retry immediately
        }
        sleepSync(4 + Math.min(20, i * 2));
        continue;
      }
      if (RETRYABLE_FS_CODES.has(code)) {
        sleepSync(5 + i * 2);
        continue;
      }
      return false;
    }
  }
  if (!locked) return false;

  let tmpPath = null;
  try {
    let current = defaultFn();
    if (fs.existsSync(filePath)) {
      try {
        const st = fs.statSync(filePath);
        if (st.isFile() && st.size <= MAX_STORE_BYTES) {
          const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            current = parsed;
          }
        }
      } catch {
        // Corrupt file falls back to clean default
      }
    }
    const next = mutateFn(current);
    tmpPath = `${filePath}.${randomUUID()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(next), {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    if (readLockSafe(lockPath) !== ownerContent) {
      unlinkSafe(tmpPath);
      tmpPath = null;
      return false;
    }
    if (!renameWithRetry(tmpPath, filePath)) {
      unlinkSafe(tmpPath);
      tmpPath = null;
      return false;
    }
    tmpPath = null;
    return true;
  } catch {
    if (tmpPath) unlinkSafe(tmpPath);
    return false;
  } finally {
    if (readLockSafe(lockPath) === ownerContent) {
      unlinkSafe(lockPath);
    }
  }
}

function hashKey(raw) {
  return createHash("sha256").update(String(raw)).digest("hex").slice(0, 12);
}

function canonicalPath(p) {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

function normSlashLower(p) {
  return String(p).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function resolvePluginDataDir(env) {
  const raw = typeof env.PLUGIN_DATA === "string" ? env.PLUGIN_DATA.trim() : "";
  if (raw && !raw.includes("${PLUGIN_DATA}")) return raw;
  return null;
}

function normalizeArgs(rawArgs) {
  let obj = rawArgs;
  if (typeof obj === "string") {
    try {
      obj = JSON.parse(obj);
    } catch {
      return {};
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
  return obj;
}

function parseArgValue(value) {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
    trimmed === "true" ||
    trimmed === "false"
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return value;
    }
  }
  return value;
}

function extractDeckCallArgs(toolCall) {
  if (!toolCall || typeof toolCall !== "object") return null;
  const name = typeof toolCall.name === "string" ? toolCall.name : "";
  const args = normalizeArgs(toolCall.args ?? toolCall.arguments);
  if (name === "deck_actions") return args;
  if (name !== "call_mcp_tool") return null;
  const toolName = parseArgValue(
    args.ToolName ?? args.toolName ?? args.tool_name
  );
  if (toolName !== "deck_actions") return null;
  const rawInner = args.Arguments ?? args.arguments;
  const inner = normalizeArgs(parseArgValue(rawInner));
  return inner;
}

/**
 * Compute deterministic 1-to-1 invocation correlation key matching src/routing-policy.ts.
 * Returns null if the call carries no distinguishing fields (e.g. empty `{}`).
 */
export function computeCallCorrelationKey(deckArgs) {
  if (!deckArgs || typeof deckArgs !== "object") return null;
  const clean = (v) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().toLowerCase() : "");
  const heading = clean(parseArgValue(deckArgs.heading));
  const rawActions = parseArgValue(deckArgs.actions);
  const actions = Array.isArray(rawActions)
    ? rawActions
        .filter((a) => a && typeof a === "object")
        .map((a) => `${clean(a.id)}:${clean(a.label)}`)
        .join("|")
    : "";
  const rawTs = parseArgValue(deckArgs.taskState);
  const ts = rawTs && typeof rawTs === "object" ? rawTs : {};
  const tsPart = `${clean(ts.remaining)}:${clean(ts.parallel)}:${clean(ts.goalSeed)}`;
  const rawKey = `${heading}||${actions}||${tsPart}`;
  if (rawKey === "||||::") return null;
  return `corr_${hashKey(rawKey)}`;
}

function readBufferSlice(filePath, start, length) {
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(length);
    const bytesRead = fs.readSync(fd, buf, 0, length, start);
    return buf.subarray(0, bytesRead);
  } finally {
    fs.closeSync(fd);
  }
}

function readJsonLinesRange(filePath, start, end, dropLeadingPartial) {
  const len = end - start;
  if (len <= 0) return { entries: [], nextOffset: start };
  const buf = readBufferSlice(filePath, start, len);
  let text = buf.toString("utf8");
  let consumedBytes = buf.length;
  if (dropLeadingPartial && start > 0) {
    const nl = text.indexOf("\n");
    if (nl === -1) return { entries: [], nextOffset: start };
    text = text.slice(nl + 1);
  }
  // Discard trailing incomplete line if not newline-terminated so partial writes never double-count or skip
  const lastNl = text.lastIndexOf("\n");
  if (lastNl === -1) {
    return { entries: [], nextOffset: start };
  }
  const trailing = text.slice(lastNl + 1);
  if (trailing.length > 0) {
    consumedBytes = buf.length - Buffer.byteLength(trailing, "utf8");
    text = text.slice(0, lastNl + 1);
  }
  const entries = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        entries.push(parsed);
      }
    } catch {
      // Ignore malformed line fail-open
    }
  }
  return { entries, nextOffset: start + consumedBytes };
}

function inspectAuthoritativeSwarm(event, transcriptPath) {
  const candidates = [];
  const artifactDir =
    typeof event.artifactDirectoryPath === "string"
      ? event.artifactDirectoryPath.trim()
      : "";
  if (artifactDir) {
    candidates.push(
      path.join(artifactDir, ".system_generated", "swarm", "members.json")
    );
  }
  if (transcriptPath) {
    candidates.push(
      path.join(
        path.dirname(path.dirname(transcriptPath)),
        "swarm",
        "members.json"
      )
    );
  }
  for (const membersPath of candidates) {
    try {
      if (!fs.existsSync(membersPath)) continue;
      const st = fs.statSync(membersPath);
      if (!st.isFile() || st.size > MAX_MEMBERS_BYTES) continue;
      const parsed = JSON.parse(fs.readFileSync(membersPath, "utf8"));
      if (
        !parsed ||
        typeof parsed !== "object" ||
        !parsed.members ||
        typeof parsed.members !== "object" ||
        Array.isArray(parsed.members)
      ) {
        continue;
      }
      let alive = 0;
      for (const [name, member] of Object.entries(parsed.members)) {
        if (
          name !== "monitor" &&
          member &&
          typeof member === "object" &&
          !Array.isArray(member) &&
          member.role === "worker" &&
          member.killed !== true &&
          String(member.phase || "").toUpperCase() !== "KILLED"
        ) {
          alive += 1;
        }
      }
      return alive > 0;
    } catch {
      // Fail-open to next candidate
    }
  }
  return null;
}

/**
 * Authoritative check of persisted schema-v3 loop-state.json files under `<antigravityRoot>/loop_campaigns`.
 * Matches either `conversation_id` OR canonical `repo_root === cwd`, validating non-expired ACTIVE status.
 */
function inspectAuthoritativeLoop(event, nowMs) {
  const convId =
    typeof event.conversationId === "string" ? event.conversationId.trim() : "";
  const artifactDir =
    typeof event.artifactDirectoryPath === "string"
      ? event.artifactDirectoryPath.trim()
      : "";
  const cwdRaw =
    typeof event.cwd === "string" && event.cwd.trim()
      ? event.cwd.trim()
      : Array.isArray(event.workspacePaths) && event.workspacePaths[0]
        ? String(event.workspacePaths[0]).trim()
        : "";
  const cwdCanon = cwdRaw ? normSlashLower(canonicalPath(cwdRaw)) : "";

  if (!artifactDir || (!convId && !cwdCanon)) return null;

  try {
    const brainParent = path.dirname(artifactDir);
    if (path.basename(brainParent).toLowerCase() !== "brain") return null;
    const campaignsRoot = path.join(path.dirname(brainParent), "loop_campaigns");
    if (!fs.existsSync(campaignsRoot)) return null;

    let matchedAny = false;
    let foundActive = false;
    for (const repoEntry of fs.readdirSync(campaignsRoot, { withFileTypes: true }).slice(0, 40)) {
      if (!repoEntry.isDirectory()) continue;
      const repoDir = path.join(campaignsRoot, repoEntry.name);
      for (const campEntry of fs.readdirSync(repoDir, { withFileTypes: true }).slice(0, 40)) {
        if (!campEntry.isDirectory()) continue;
        const stateFile = path.join(repoDir, campEntry.name, "loop-state.json");
        if (!fs.existsSync(stateFile)) continue;
        const st = fs.statSync(stateFile);
        if (!st.isFile() || st.size > MAX_STORE_BYTES) continue;
        let parsed;
        try {
          parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
        } catch {
          continue;
        }
        if (!parsed || typeof parsed !== "object") continue;

        const stateConv =
          parsed.conversation_id ||
          parsed.context?.conversation_id ||
          "";
        const stateRepoRoot =
          typeof parsed.repo_root === "string" && parsed.repo_root.trim()
            ? normSlashLower(canonicalPath(parsed.repo_root.trim()))
            : "";

        const convMatch = Boolean(convId && stateConv && stateConv === convId);
        const repoMatch = Boolean(cwdCanon && stateRepoRoot && stateRepoRoot === cwdCanon);
        if (!convMatch && !repoMatch) continue;

        matchedAny = true;
        if (String(parsed.status || "").toUpperCase() !== "ACTIVE") {
          continue;
        }
        // Check expiry & heartbeat freshness so abandoned campaigns never permanently suppress
        const expiresRaw = parsed.budgets?.expires_at_utc || parsed.expires_at_utc;
        if (typeof expiresRaw === "string" && expiresRaw.trim()) {
          const expMs = Date.parse(expiresRaw);
          if (Number.isFinite(expMs) && expMs < nowMs) {
            continue;
          }
        }
        const hbRaw = parsed.last_heartbeat_utc || parsed.updated_at_utc;
        if (typeof hbRaw === "string" && hbRaw.trim()) {
          const hbMs = Date.parse(hbRaw);
          if (Number.isFinite(hbMs) && nowMs - hbMs > ACTIVE_LOOP_STALE_MS) {
            continue;
          }
        }
        foundActive = true;
      }
    }
    if (foundActive) return true;
    return matchedAny ? false : null;
  } catch {
    return null;
  }
}

/**
 * Parse an optional Markdown privacy denylist pointed to by `ACTION_LAUNCHPAD_PRIVACY_FILE`:
 * - Checked Markdown list items: `- [X] <drive>:\<repo>\...` / `* [x] /path/...` (ignores unchecked `- [ ]`)
 * - Backtick-quoted absolute paths on non-unchecked lines: `` `<drive>:\<repo>\...` ``
 * Also honors optional `ACTION_LAUNCHPAD_PROTECTED_REPOS` (comma/semicolon-separated paths or repo basenames).
 */
function loadDynamicProtectedPatterns(env) {
  const extraPaths = new Set();
  const privacyFile =
    typeof env.ACTION_LAUNCHPAD_PRIVACY_FILE === "string"
      ? env.ACTION_LAUNCHPAD_PRIVACY_FILE.trim()
      : "";
  if (!privacyFile) return [];

  const addCandidatePath = (rawPath) => {
    const cleaned = String(rawPath || "")
      .trim()
      .replace(/^`+|`+$/g, "")
      .replace(/\s+(?:—|--|\||#|（|\().*$/, "")
      .trim();
    if (!/^(?:[A-Za-z]:[\\/]|\/)/.test(cleaned) || cleaned.length < 4) return;
    extraPaths.add(normSlashLower(cleaned));
    extraPaths.add(normSlashLower(canonicalPath(cleaned)));
  };

  try {
    if (fs.existsSync(privacyFile)) {
      const st = fs.statSync(privacyFile);
      if (st.isFile() && st.size <= MAX_PRIVACY_BYTES) {
        const text = fs.readFileSync(privacyFile, "utf8");
        for (const rawLine of text.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line) continue;
          // Explicitly skip unchecked `- [ ]` items
          if (/^[-*]\s*\[\s\]\s+/.test(line)) continue;
          const checkedMatch = line.match(/^[-*]\s*\[[xX]\]\s+(.+)$/);
          if (checkedMatch) {
            addCandidatePath(checkedMatch[1]);
          }
          for (const m of line.matchAll(/`([A-Za-z]:[\\/][^`\r\n]+|\/[^`\r\n]+)`/g)) {
            addCandidatePath(m[1]);
          }
        }
      }
    }
  } catch {
    // Fail-open
  }
  return Array.from(extraPaths);
}

function detectProtectedRepo(event, env) {
  const rawCandidates = [];
  if (typeof event.cwd === "string" && event.cwd.trim()) {
    rawCandidates.push(event.cwd.trim());
  }
  if (Array.isArray(event.workspacePaths)) {
    for (const p of event.workspacePaths) {
      if (typeof p === "string" && p.trim()) rawCandidates.push(p.trim());
    }
  }
  if (rawCandidates.length === 0) return false;

  const expanded = [];
  for (const c of rawCandidates) {
    const resolved = path.resolve(c);
    expanded.push(resolved);
    const canon = canonicalPath(resolved);
    if (canon !== resolved) expanded.push(canon);
  }

  if (expanded.some((p) => GENERIC_SENSITIVE_DIR_RE.test(p))) {
    return true;
  }

  if (
    typeof env.ACTION_LAUNCHPAD_PROTECTED_REPOS === "string" &&
    env.ACTION_LAUNCHPAD_PROTECTED_REPOS.trim()
  ) {
    const tokens = env.ACTION_LAUNCHPAD_PROTECTED_REPOS.split(/[;,]/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const p of expanded) {
      const low = normSlashLower(p);
      const segments = low.split("/");
      for (const tok of tokens) {
        const normTok = normSlashLower(tok);
        if (!normTok) continue;
        if (normTok.includes("/") || /^[a-z]:/.test(normTok)) {
          if (low === normTok || low.startsWith(`${normTok}/`)) return true;
        } else if (segments.includes(normTok)) {
          return true;
        }
      }
    }
  }

  const dynamicDenied = loadDynamicProtectedPatterns(env);
  for (const p of expanded) {
    const low = normSlashLower(p);
    for (const denied of dynamicDenied) {
      if (low === denied || low.startsWith(`${denied}/`)) {
        return true;
      }
    }
  }
  return false;
}

function updateMonotonicTurnCursor(dataDir, sessionHash, transcriptPath, fileSize) {
  const tailStart = Math.max(0, fileSize - TAIL_BYTES);
  const tailEntries = readJsonLinesRange(
    transcriptPath,
    tailStart,
    fileSize,
    tailStart > 0
  ).entries;

  if (!dataDir) {
    let turns = 0;
    for (const e of tailEntries) {
      if (
        e.type === "USER_INPUT" &&
        e.source === "USER_EXPLICIT" &&
        !AUTOMATION_MARKER_RE.test(String(e.content || ""))
      ) {
        turns += 1;
      }
    }
    return { userTurns: turns, tailEntries };
  }

  const cursorFile = path.join(dataDir, "turn-cursors.json");
  let finalTurns = 0;

  const ok = atomicModifyJson(
    cursorFile,
    () => ({}),
    (store) => {
      const prev =
        Object.hasOwn(store, sessionHash) &&
        store[sessionHash] &&
        typeof store[sessionHash] === "object"
          ? store[sessionHash]
          : null;

      let offset = 0;
      let turns = 0;
      if (
        prev &&
        typeof prev.offset === "number" &&
        prev.offset >= 0 &&
        prev.offset <= fileSize
      ) {
        offset = prev.offset;
        turns =
          typeof prev.userTurns === "number" && prev.userTurns >= 0
            ? prev.userTurns
            : 0;
      }

      if (offset < fileSize) {
        const jumpedMidFile = fileSize - offset > 2 * 1024 * 1024;
        const scanStart = jumpedMidFile ? fileSize - 2 * 1024 * 1024 : offset;
        // CRITICAL (R2-BUG2 fix): offset is already aligned to an exact newline boundary!
        // Only drop leading partial line if we jumped past the 2MB delta cap (scanStart > offset).
        const { entries, nextOffset } = readJsonLinesRange(
          transcriptPath,
          scanStart,
          fileSize,
          jumpedMidFile
        );
        for (const e of entries) {
          if (
            e.type === "USER_INPUT" &&
            e.source === "USER_EXPLICIT" &&
            !AUTOMATION_MARKER_RE.test(String(e.content || ""))
          ) {
            turns += 1;
          }
        }
        offset = nextOffset;
      }
      finalTurns = turns;

      const entriesArr = Object.entries(store)
        .filter(([k]) => k !== sessionHash)
        .slice(-(MAX_CURSORS - 1));
      const trimmed = Object.fromEntries(entriesArr);
      trimmed[sessionHash] = { offset, userTurns: turns, updatedAt: Date.now() };
      return trimmed;
    }
  );

  if (!ok) {
    let fallbackTurns = 0;
    for (const e of tailEntries) {
      if (
        e.type === "USER_INPUT" &&
        e.source === "USER_EXPLICIT" &&
        !AUTOMATION_MARKER_RE.test(String(e.content || ""))
      ) {
        fallbackTurns += 1;
      }
    }
    return { userTurns: fallbackTurns, tailEntries };
  }

  return { userTurns: finalTurns, tailEntries };
}

/**
 * Read-only, zero-deny PreToolUse bridge for deck_actions.
 * Writes sanitized session context indexed by 1-to-1 `callCorrelationKey` (and `byCwd` with
 * same-CWD conflict tracking) to PLUGIN_DATA/session-context.json, always returning {}.
 */
export function evaluatePreToolContext(event, options = {}) {
  const env = options.env ?? process.env;
  if (!event || typeof event !== "object" || Array.isArray(event)) return {};
  if (
    env.ACTION_LAUNCHPAD_DISABLE_HOOK === "1" ||
    env.ACTION_LAUNCHPAD_DISABLE_ORCHESTRATION === "1"
  ) {
    return {};
  }
  const deckArgs = extractDeckCallArgs(event.toolCall);
  if (!deckArgs) {
    return {};
  }

  const dataDir = resolvePluginDataDir(env);
  if (!dataDir) {
    return {};
  }

  const nowMs = options.nowMs ?? Date.now();
  const transcriptPath =
    typeof event.transcriptPath === "string" ? event.transcriptPath.trim() : "";
  const convId =
    typeof event.conversationId === "string" && event.conversationId.trim()
      ? event.conversationId.trim()
      : transcriptPath || "standalone";
  const sessionHash = hashKey(convId);

  let userTurns = 0;
  const authLoop = inspectAuthoritativeLoop(event, nowMs);
  const authSwarm = inspectAuthoritativeSwarm(event, transcriptPath);
  let activeLoop = authLoop === true;
  let activeSwarm = authSwarm === true;

  if (transcriptPath) {
    try {
      const stat = fs.statSync(transcriptPath);
      if (stat.isFile() && stat.size > 0) {
        const headText = readBufferSlice(
          transcriptPath,
          0,
          Math.min(stat.size, HEAD_BYTES)
        ).toString("utf8");
        const firstNl = headText.indexOf("\n");
        const firstLine = (firstNl === -1 ? headText : headText.slice(0, firstNl)).trim();
        let isTopLevel = true;
        try {
          const first = JSON.parse(firstLine);
          if (
            !first ||
            first.type !== "USER_INPUT" ||
            first.source !== "USER_EXPLICIT" ||
            AUTOMATION_MARKER_RE.test(String(first.content || ""))
          ) {
            isTopLevel = false;
          }
        } catch {
          isTopLevel = false;
        }
        if (!isTopLevel) {
          return {};
        }

        const cursorRes = updateMonotonicTurnCursor(
          dataDir,
          sessionHash,
          transcriptPath,
          stat.size
        );
        userTurns = cursorRes.userTurns;

        let lastToolWasLoopDriver = false;
        for (const e of cursorRes.tailEntries) {
          if (e.type === "GENERIC" && authLoop === null && lastToolWasLoopDriver) {
            const c = String(e.content || "");
            if (LOOP_TERMINAL_JSON_RE.test(c)) {
              activeLoop = false;
            }
            lastToolWasLoopDriver = false;
          } else if (e.type === "PLANNER_RESPONSE" && Array.isArray(e.tool_calls)) {
            lastToolWasLoopDriver = false;
            for (const tc of e.tool_calls) {
              if (!tc || typeof tc !== "object") continue;
              const nm = String(tc.name || "");
              const args = normalizeArgs(tc.args ?? tc.arguments);
              if (nm === "run_command" && authLoop === null) {
                const cmd = String(parseArgValue(args.CommandLine ?? "") ?? "");
                if (LOOP_START_CMD_RE.test(cmd)) {
                  lastToolWasLoopDriver = true;
                  if (LOOP_STOP_ARG_RE.test(cmd)) {
                    activeLoop = false;
                  } else if (!/\bpreflight\b/i.test(cmd)) {
                    activeLoop = true;
                  }
                }
              } else if (nm === "swarm" && authSwarm === null) {
                const act = String(parseArgValue(args.action ?? "") ?? "").toLowerCase();
                if (act === "add" || act === "title") {
                  activeSwarm = true;
                } else if (act === "kill" || act === "kill_all") {
                  activeSwarm = false;
                }
              }
            }
          }
        }
      }
    } catch {
      // Fail-open
    }
  }

  const snapshot = {
    sessionHash,
    userTurns,
    activeLoop,
    activeSwarm,
    protectedRepo: detectProtectedRepo(event, env),
    ts: nowMs,
  };

  const storePath = path.join(dataDir, "session-context.json");
  const cwdRaw =
    typeof event.cwd === "string" && event.cwd.trim()
      ? event.cwd.trim()
      : Array.isArray(event.workspacePaths) && event.workspacePaths[0]
        ? String(event.workspacePaths[0])
        : "";
  const cwdKey = cwdRaw ? hashKey(canonicalPath(cwdRaw).toLowerCase()) : null;
  const corrKey = computeCallCorrelationKey(deckArgs);

  atomicModifyJson(
    storePath,
    () => ({ byCorr: {}, byCwd: {} }),
    (store) => {
      const prevCorr =
        store.byCorr && typeof store.byCorr === "object" && !Array.isArray(store.byCorr)
          ? store.byCorr
          : {};
      const nextByCorr = Object.fromEntries(
        Object.entries(prevCorr)
          .filter(
            ([, v]) =>
              v &&
              typeof v === "object" &&
              typeof v.ts === "number" &&
              nowMs - v.ts <= CONTEXT_RETENTION_MS
          )
          .slice(-(MAX_ENTRIES - 1))
      );
      if (corrKey) {
        const existing = nextByCorr[corrKey];
        if (
          existing &&
          existing.snapshot &&
          existing.snapshot.sessionHash !== snapshot.sessionHash &&
          nowMs - existing.ts <= 15_000
        ) {
          // Two distinct concurrent sessions emitted identical call args -> mark conflict fail-closed
          nextByCorr[corrKey] = {
            snapshot,
            ts: nowMs,
            conflict: true,
            anyProtected: Boolean(existing.anyProtected || existing.snapshot.protectedRepo || snapshot.protectedRepo),
            anyActiveLoop: Boolean(existing.anyActiveLoop || existing.snapshot.activeLoop || snapshot.activeLoop),
            anyActiveSwarm: Boolean(existing.anyActiveSwarm || existing.snapshot.activeSwarm || snapshot.activeSwarm),
          };
        } else {
          nextByCorr[corrKey] = {
            snapshot,
            ts: nowMs,
            conflict: false,
            anyProtected: snapshot.protectedRepo,
            anyActiveLoop: snapshot.activeLoop,
            anyActiveSwarm: snapshot.activeSwarm,
          };
        }
      }

      const prevCwd =
        store.byCwd && typeof store.byCwd === "object" && !Array.isArray(store.byCwd)
          ? store.byCwd
          : {};
      const nextByCwd = Object.fromEntries(
        Object.entries(prevCwd)
          .filter(
            ([, v]) =>
              v &&
              typeof v === "object" &&
              typeof v.ts === "number" &&
              nowMs - v.ts <= CONTEXT_RETENTION_MS
          )
          .slice(-(MAX_ENTRIES - 1))
      );
      if (cwdKey) {
        const prev = nextByCwd[cwdKey];
        const sameCwdConflict = Boolean(
          prev &&
            prev.sessionHash &&
            prev.sessionHash !== snapshot.sessionHash &&
            nowMs - prev.ts <= 15_000
        );
        nextByCwd[cwdKey] = {
          ...snapshot,
          ...(sameCwdConflict
            ? {
                ambiguous: true,
                protectedRepo: Boolean(prev.protectedRepo || snapshot.protectedRepo),
                activeLoop: Boolean(prev.activeLoop || snapshot.activeLoop),
                activeSwarm: Boolean(prev.activeSwarm || snapshot.activeSwarm),
              }
            : {}),
        };
      }
      return { byCorr: nextByCorr, byCwd: nextByCwd };
    }
  );

  return {};
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    const argvPath = fs.realpathSync(path.resolve(process.argv[1]));
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    return process.platform === "win32"
      ? argvPath.toLowerCase() === selfPath.toLowerCase()
      : argvPath === selfPath;
  } catch {
    const argvPath = path.resolve(process.argv[1]);
    const selfPath = fileURLToPath(import.meta.url);
    return process.platform === "win32"
      ? argvPath.toLowerCase() === selfPath.toLowerCase()
      : argvPath === selfPath;
  }
}

function runCli() {
  try {
    const raw = fs.readFileSync(0, "utf8");
    if (!raw || !raw.trim()) {
      process.stdout.write("{}\n");
      return;
    }
    const event = JSON.parse(raw);
    const result = evaluatePreToolContext(event);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch {
    process.stdout.write("{}\n");
  }
}

if (isMainModule()) {
  runCli();
}
