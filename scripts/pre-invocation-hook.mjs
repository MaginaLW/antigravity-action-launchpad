import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HEAD_BYTES = 16384;
const TAIL_BYTES = 131072;
const MAX_CONVERSATIONS = 64;
const MAX_STEPS_PER_CONV = 32;
const AUTOMATION_MARKER_RE = /\[[A-Z0-9_-]*AUTOMATION\]/;
const RETRYABLE_FS_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

const PLAN_OFF_RE =
  /<SYSTEM_MESSAGE>\s*\r?\n\s*Plan mode is off:\s*this turn runs on the execution model\./;
const PLAN_ON_SYS_RE = /Plan mode is on:/i;
const PLAN_ON_GENERIC_RE = /\bPlan mode is on\.\s*$/m;

export const REMINDER_MESSAGE =
  '[Action Launchpad] Execution handoff active (`Plan mode is off`). When emitting your final answer, include your full prose AND invoke `call_mcp_tool` (`ServerName`: registered `*_deck` server such as "antigravity-action-launchpad_deck", `ToolName`: "deck_actions") in that same final assistant message (matching the user\'s conversation language; skip only for pleasantries, waiting on background tasks/login, or genuinely zero next step — do NOT skip if manual follow-up steps, leftover workspace items, or a long-session handoff remain). ALWAYS pass `taskState` (`remaining`: done|trivial|blocked|single|multi_step, `parallel`: none|independent|multi_wave, and `goalSeed` when multi_step or parallel != none) describing future remaining work so the server deterministically routes `autonomous-loop` / `Swarm (T2_swarm)` opt-in actions and cooldown without hand-writing 7-field drafts or passive above-card `/swarm` prose. Respect hard gates (routine L0 work gets 0 skills; never suggest `ship` with unresolved conflicts or unverified edits; never suggest external third-party/paid API skills in restricted or privacy-protected repos; never bare slash commands in `prompt`; never call native `swarm` unprompted outside explicit `/swarm`, an active swarm, or a user-clicked `autonomous-loop` `T2_swarm` wave). Then reply with ONLY the verbatim closing line returned by the tool.';

function sleepSync(ms) {
  try {
    Atomics.wait(SLEEP_BUF, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

function readFileSlice(filePath, start, length) {
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(length);
    const bytesRead = fs.readSync(fd, buf, 0, length, start);
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function readFirstLineJson(filePath, fileSize) {
  const len = Math.min(fileSize, HEAD_BYTES);
  if (len <= 0) return null;
  const chunk = readFileSlice(filePath, 0, len);
  const nl = chunk.indexOf("\n");
  const line = (nl === -1 ? chunk : chunk.slice(0, nl)).trim();
  if (!line) return null;
  try {
    const parsed = JSON.parse(line);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function readTailJsonLines(filePath, fileSize) {
  if (fileSize <= 0) return [];
  const start = Math.max(0, fileSize - TAIL_BYTES);
  const len = fileSize - start;
  let chunk = readFileSlice(filePath, start, len);
  if (start > 0) {
    const firstNl = chunk.indexOf("\n");
    if (firstNl === -1) return [];
    chunk = chunk.slice(firstNl + 1);
  }
  const entries = [];
  for (const raw of chunk.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object") {
        entries.push(parsed);
      }
    } catch {
      // Ignore malformed/partial lines fail-open
    }
  }
  return entries;
}

function resolveStatePath(event, env) {
  const artifactDir =
    typeof event.artifactDirectoryPath === "string"
      ? event.artifactDirectoryPath.trim()
      : "";
  if (artifactDir) {
    return path.join(artifactDir, "scratch", ".action-launchpad-hook-state.json");
  }
  const pluginData =
    typeof env.PLUGIN_DATA === "string" ? env.PLUGIN_DATA.trim() : "";
  if (pluginData && !pluginData.includes("${PLUGIN_DATA}")) {
    return path.join(pluginData, "action-launchpad-hook-state.json");
  }
  return path.join(os.tmpdir(), "antigravity-action-launchpad-hook-state.json");
}

function resolveConversationId(event, transcriptPath) {
  const raw =
    typeof event.conversationId === "string" ? event.conversationId.trim() : "";
  if (raw) return raw;
  const fallback = path.basename(
    path.dirname(path.dirname(path.dirname(transcriptPath)))
  );
  return fallback || "default";
}

function loadState(statePath) {
  try {
    if (!fs.existsSync(statePath)) return Object.create(null);
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return Object.create(null);
    }
    const clean = Object.create(null);
    for (const [k, v] of Object.entries(parsed)) {
      if (Array.isArray(v)) {
        clean[k] = v.filter((n) => Number.isInteger(n));
      }
    }
    return clean;
  } catch {
    return Object.create(null);
  }
}

function saveStateAtomic(statePath, state) {
  let tmpPath = null;
  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true, mode: 0o700 });
    const keys = Object.keys(state);
    const trimmed = Object.create(null);
    for (const k of keys.slice(-MAX_CONVERSATIONS)) {
      trimmed[k] = (state[k] || []).slice(-MAX_STEPS_PER_CONV);
    }
    tmpPath = `${statePath}.${randomUUID()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(trimmed), {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    for (let i = 0; i < 6; i++) {
      try {
        fs.renameSync(tmpPath, statePath);
        tmpPath = null;
        return;
      } catch (err) {
        if (!RETRYABLE_FS_CODES.has(String(err?.code || "")) || i === 5) throw err;
        sleepSync(5 * (i + 1));
      }
    }
  } catch {
    if (tmpPath) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup errors
      }
    }
  }
}

function toolCallIsDeckOrAsk(tc) {
  if (!tc || typeof tc !== "object") return false;
  const name = typeof tc.name === "string" ? tc.name : "";
  if (name === "deck_actions" || name === "ask_question") return true;
  if (name === "call_mcp_tool") {
    const rawArgs = tc.args ?? tc.arguments ?? {};
    const argsStr =
      typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs);
    if (argsStr.includes("deck_actions")) return true;
  }
  return false;
}

export function evaluatePreInvocation(event, options = {}) {
  const env = options.env ?? process.env;
  if (!event || typeof event !== "object" || Array.isArray(event)) {
    return {};
  }
  if (env.ACTION_LAUNCHPAD_DISABLE_HOOK === "1") {
    return {};
  }
  if (
    typeof event.hookEventName === "string" &&
    event.hookEventName.length > 0 &&
    event.hookEventName !== "PreInvocation"
  ) {
    return {};
  }
  if (AUTOMATION_MARKER_RE.test(String(event.lastUserInput || ""))) {
    return {};
  }

  const transcriptPath =
    typeof event.transcriptPath === "string" ? event.transcriptPath.trim() : "";
  if (!transcriptPath) {
    return {};
  }

  let stat;
  try {
    stat = fs.statSync(transcriptPath);
  } catch {
    return {};
  }
  if (!stat.isFile() || stat.size <= 0) {
    return {};
  }

  const firstEntry = readFirstLineJson(transcriptPath, stat.size);
  if (
    !firstEntry ||
    firstEntry.type !== "USER_INPUT" ||
    firstEntry.source !== "USER_EXPLICIT" ||
    AUTOMATION_MARKER_RE.test(String(firstEntry.content || ""))
  ) {
    return {};
  }

  const tailEntries = readTailJsonLines(transcriptPath, stat.size);
  if (tailEntries.length === 0) {
    return {};
  }

  let lastUserIdx = -1;
  for (let i = tailEntries.length - 1; i >= 0; i--) {
    const e = tailEntries[i];
    if (e.type === "USER_INPUT" && e.source === "USER_EXPLICIT") {
      lastUserIdx = i;
      break;
    }
  }
  const turnSlice =
    lastUserIdx >= 0 ? tailEntries.slice(lastUserIdx + 1) : tailEntries;

  let handoffPos = -1;
  for (let i = turnSlice.length - 1; i >= 0; i--) {
    const e = turnSlice[i];
    if (
      e.type === "SYSTEM_MESSAGE" &&
      e.source === "SYSTEM" &&
      typeof e.content === "string" &&
      PLAN_OFF_RE.test(e.content)
    ) {
      handoffPos = i;
      break;
    }
  }
  if (handoffPos === -1) {
    return {};
  }

  const handoffEntry = turnSlice[handoffPos];
  const handoffStepIdx = Number.isInteger(handoffEntry.step_index)
    ? handoffEntry.step_index
    : null;
  if (handoffStepIdx === null) {
    return {};
  }

  let plannerResponsesAfterHandoff = 0;
  for (let i = handoffPos + 1; i < turnSlice.length; i++) {
    const e = turnSlice[i];
    const content = String(e.content || "");

    if (
      e.type === "SYSTEM_MESSAGE" &&
      e.source === "SYSTEM" &&
      (PLAN_ON_SYS_RE.test(content) || content.includes("[plan review due]"))
    ) {
      return {};
    }
    if (e.type === "GENERIC" && PLAN_ON_GENERIC_RE.test(content)) {
      return {};
    }
    if (
      e.type === "GENERIC" &&
      content.includes("Rendered inline Action Launchpad")
    ) {
      return {};
    }
    if (e.type === "PLANNER_RESPONSE") {
      plannerResponsesAfterHandoff += 1;
      const tcs = Array.isArray(e.tool_calls) ? e.tool_calls : [];
      if (tcs.some(toolCallIsDeckOrAsk)) {
        return {};
      }
    }
  }

  if (plannerResponsesAfterHandoff > 1) {
    return {};
  }

  const convId = resolveConversationId(event, transcriptPath);
  const statePath = resolveStatePath(event, env);
  const state = loadState(statePath);
  const seen = Array.isArray(state[convId]) ? state[convId] : [];
  if (seen.includes(handoffStepIdx)) {
    return {};
  }

  state[convId] = [...seen, handoffStepIdx];
  saveStateAtomic(statePath, state);

  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: REMINDER_MESSAGE,
        },
      },
    ],
    terminationBehavior: "",
  };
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
    const result = evaluatePreInvocation(event);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch {
    process.stdout.write("{}\n");
  }
}

if (isMainModule()) {
  runCli();
}
