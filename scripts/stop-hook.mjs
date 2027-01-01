import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HEAD_BYTES = 65536;
const TAIL_BYTES = 262144;
const MAX_STATE_BYTES = 1024 * 1024;
const MAX_MEMBERS_BYTES = 1024 * 1024;
const MAX_DIAG_BYTES = 262144;
const MAX_CONVERSATIONS = 64;
const MAX_STEPS_PER_CONV = 32;

const AUTOMATION_MARKER_RE = /\[[A-Z0-9_-]*AUTOMATION\]/;
const WORKFLOW_CHILD_RE =
  /When you are done,\s*call the [`'"]?finish[`'"]? tool with your result\.\s*$/i;

const PLAN_OFF_RE =
  /<SYSTEM_MESSAGE>[ \t]*\r?\n[ \t]*Plan mode is off:[ \t]*this turn runs on the execution model\./;
const PLAN_ON_SYS_RE = /Plan mode is on:/i;
const PLAN_ON_GENERIC_RE = /\bPlan mode is on\.\s*$/m;
const WAKE_BOUNDARY_RE = /\[(?:Message|board)\]/;

const STEP_B_CLOSING_RE =
  /^(?:如需继续，请直接点选上方选项。|请直接点选上方确认或取消。|Pick an option above to continue\.|Confirm or cancel using the options above\.)$/;
const DECK_SCHEMA_PATH_RE = /(?:^|[\\/])deck_actions\.json$/i;
const BG_TASK_STARTED_RE =
  /^Tool is running as a background task with task id:/m;

const PLEASANTRY_RE =
  /^(?:谢谢(?:你|啦|了)?|多谢|感谢|好的|好(?:的)?(?:吧|呀|啦|了)?|行|可以|明白(?:了)?|收到(?:了)?|了解(?:了)?|知道(?:了)?|没问题|辛苦(?:了)?|拜拜|再见|不客气|不用(?:了)?|算了|ok|okay|k|thx|ty|thanks?(?:\s+a\s+lot)?|thank\s+you|got\s+it|sounds\s+good|looks\s+good|lgtm|great|cool|nice|perfect|awesome|all\s+good|done|bye|no\s+thanks|never\s*mind)$/i;
const WRAP_UP_RE =
  /(?:先到这里|本次先到这里|先这样|暂不继续|不用继续|wrap\s*up|that'?s\s+all|all\s+set|nothing\s+else)/i;
const WAITING_PROSE_RE =
  /(?:等待.{0,30}(?:完成|通知|触发|返回|结果|唤醒|结束)|待.{0,24}(?:后台任务|任务|测试|构建|运行).{0,12}(?:完成|结束|返回)|已挂起等待|定时(?:检查|复查)|请先在浏览器.{0,20}(?:登录|完成|支付|验证)|完成后(?:我将|会自动|再继续)|\bwaiting (?:for|on)\b.{0,80}\b(?:finish|complete|response|notification|login|payment|turn|results?)\b|\bonce (?:they'?re|it'?s) done\b|\bonce they report back\b|\bplease (?:sign in|log in|complete payment|solve the captcha)\b)/i;
const TERMINAL_CLOSURE_RE =
  /(?:已全部收口|无需进一步操作|暂无后续(?:操作|步骤)|本次(?:排查|任务)?先到这里|no further action (?:needed|required)|nothing (?:else|more) to do)/i;

const CLARIFY_LEADIN_RE =
  /(?:请先确认以下|请确认以下|请回答以下|确认以下.{0,12}(?:项|个|点|问题)|需要先确认|请先明确以下|please confirm the following|please answer the following|before (?:i|we) proceed.{0,30}(?:confirm|clarify)|a few (?:quick )?questions)/i;
const DECK_LEADIN_RE =
  /(?:请决定下一步|请选择下一步|请选择.{0,10}(?:操作|选项|方向|方案)|请拍板|请指示|请确认方向|你可以选(?:择|一个)|下一步(?:建议|操作|选项|可以)|接下来(?:你可以|可以|怎么)|后续建议|可选(?:操作|方案|方向|下一步)|推荐选项|可供选择|next steps?|choose an option|pick an option|select an option|what would you like to do|how would you like to proceed|decide how to proceed)/i;
const EXPLICIT_CARD_CUE_RE =
  /(?:(?:(?:^|[。！!？?\n][ \t]*)(?:请|可直接)(?:点选|选择)(?:下方|上方)(?:快捷)?卡片)|(?:(?:请|可以|可直接|直接|按需).{0,8}(?:点选|点击|选择|从|在).{0,4}(?:下方|上方)(?:(?:快捷)?卡片|快捷选项|选项)中?(?:继续|(?:选择|点选)下一步(?:操作)?))|(?:请你?按需点选下一步|请直接点选(?:上方|下方)(?:下一步|选项)|(?:下方|上方)(?:快捷)?卡片中?(?:选择|点选)下一步(?:操作)?)|(?:(?:please |you can |feel free to )?(?:pick|choose|select|click)\s+(?:(?:a pill|your next step|the next step)\s+(?:below|above)(?:\s+to\s+(?:continue|proceed))?|(?:an option|from the (?:card|options))\s+(?:below|above)\s+to\s+(?:continue|proceed))))[。！!？?.\s]*$/i;
const DECK_RENDER_SUCCESS_LINE_RE =
  /^(?:Rendered inline Action Launchpad \((?:pills|approval)\):|Action Launchpad \(plain-text fallback — host does not advertise io\.modelcontextprotocol\/ui\))/;
const STEP_META_HEADER_RE = /^(?:Created At|Completed At):/;
const GENERIC_STEP_ERROR_RE =
  /(?:Encountered error in step execution:|MCP error\s*-?\d+|Input validation error|Invalid arguments for tool)/i;

const SUBSTANTIVE_TOOLS = new Set([
  "edit_file",
  "write_file",
  "run_command",
  "search_web",
  "read_file",
  "call_mcp_tool",
]);

const TRAILING_PUNCT_CHARS = new Set([
  "。", "！", "!", "？", "?", ".", "，", ",", "~", "～",
  " ", "\t", "\r", "\n", "\u00a0", "\u3000",
]);

export const DECK_RECOVERY_REASON =
  '[Action Launchpad Stop Guard] Your previous reply ended without invoking `deck_actions`. Do NOT repeat, re-summarize, or apologize for your previous answer — it is already visible right above. Immediately invoke `call_mcp_tool` (`ServerName`: registered `*_deck` server such as "antigravity-action-launchpad_deck", `ToolName`: "deck_actions") with empty or minimal prose so the inline card anchors cleanly at the bottom of the turn, matching the user\'s conversation language. ALWAYS pass `taskState` (`remaining`: done|trivial|blocked|single|multi_step, `parallel`: none|independent|multi_wave, and `goalSeed` when applicable) describing future remaining work so the server deterministically routes `autonomous-loop` / `Swarm (T2_swarm)` opt-in actions and cooldown. Apply hard gates (routine L0 work gets 0 skills; never suggest `ship` with unresolved conflicts or unverified edits; never suggest external third-party/paid API skills in restricted or privacy-protected repos; never bare slash commands in `prompt`; never call native `swarm` unprompted outside explicit `/swarm`, an active swarm, or a user-clicked `autonomous-loop` `T2_swarm` wave). After `deck_actions` returns, reply with ONLY the tool\'s verbatim closing line.';

export const DECK_FAILED_RECOVERY_REASON =
  '[Action Launchpad Stop Guard] Your earlier `deck_actions` tool call in this turn failed validation or execution and no card was rendered. Do NOT repeat, re-summarize, or apologize for your previous answer — it is already visible right above. Immediately re-invoke `call_mcp_tool` (`ServerName`: registered `*_deck` server such as "antigravity-action-launchpad_deck", `ToolName`: "deck_actions") with valid arguments (`actions[].tone` must be one of "primary"|"neutral"|"ghost"|"danger", each action must have string `id`/`label`/`prompt`, and `taskState` must describe future remaining work), matching the user\'s conversation language and applying skill/privacy/authorization hard gates. After `deck_actions` returns, reply with ONLY the tool\'s verbatim closing line.';

export const CLARIFY_OR_DECK_RECOVERY_REASON =
  '[Action Launchpad Stop Guard] Your previous reply ended with a dangling prompt cue without attaching a tool call. Do NOT repeat, rewrite, or apologize for your previous answer — it is already visible right above. If you intended to ask blocking clarification or confirmation questions before proceeding, invoke `ask_question` immediately (do NOT call `deck_actions` in the same turn). Otherwise, if you intended to offer non-blocking follow-up options, invoke `call_mcp_tool` (`ServerName`: registered `*_deck` server such as "antigravity-action-launchpad_deck", `ToolName`: "deck_actions") immediately (matching the user\'s conversation language and applying skill/privacy/authorization hard gates), then reply with ONLY the tool\'s verbatim closing line.';

function readFileBufferSlice(filePath, start, length) {
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(length);
    const bytesRead = fs.readSync(fd, buf, 0, length, start);
    return buf.subarray(0, bytesRead);
  } finally {
    fs.closeSync(fd);
  }
}

function readFirstLineJson(filePath, fileSize) {
  const len = Math.min(fileSize, HEAD_BYTES);
  if (len <= 0) return null;
  const chunk = readFileBufferSlice(filePath, 0, len).toString("utf8");
  const nl = chunk.indexOf("\n");
  const line = (nl === -1 ? chunk : chunk.slice(0, nl)).trim();
  if (!line) return null;
  try {
    const parsed = JSON.parse(line);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : null;
  } catch {
    return null;
  }
}

function readTailJsonLines(filePath, fileSize) {
  if (fileSize <= 0) {
    return { entries: [], tailTruncated: false, incompleteTail: false };
  }
  const tailTruncated = fileSize > TAIL_BYTES;
  let chunk;
  if (tailTruncated) {
    const start = fileSize - TAIL_BYTES;
    const readStart = start - 1;
    const buf = readFileBufferSlice(filePath, readStart, fileSize - readStart);
    if (buf.length === 0) {
      return { entries: [], tailTruncated, incompleteTail: false };
    }
    if (buf[0] === 0x0a) {
      chunk = buf.subarray(1).toString("utf8");
    } else {
      const firstNl = buf.indexOf(0x0a);
      if (firstNl === -1) {
        return { entries: [], tailTruncated, incompleteTail: false };
      }
      chunk = buf.subarray(firstNl + 1).toString("utf8");
    }
  } else {
    chunk = readFileBufferSlice(filePath, 0, fileSize).toString("utf8");
  }

  const rawLines = chunk
    .split(/\r?\n/)
    .map((raw) => raw.trim())
    .filter((line) => line.length > 0);
  const entries = [];
  let incompleteTail = false;
  for (let i = 0; i < rawLines.length; i++) {
    try {
      const parsed = JSON.parse(rawLines[i]);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        entries.push(parsed);
      } else if (i === rawLines.length - 1) {
        incompleteTail = true;
      }
    } catch {
      if (i === rawLines.length - 1) {
        incompleteTail = true;
      }
    }
  }
  return { entries, tailTruncated, incompleteTail };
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
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return {};
  }
  return obj;
}

function parseArgValue(value) {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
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

function resolveStatePath(event, env) {
  const artifactDir =
    typeof event.artifactDirectoryPath === "string"
      ? event.artifactDirectoryPath.trim()
      : "";
  if (artifactDir) {
    return path.join(artifactDir, "scratch", ".action-launchpad-stop-state.json");
  }
  const pluginData =
    typeof env.PLUGIN_DATA === "string" ? env.PLUGIN_DATA.trim() : "";
  if (pluginData) {
    return path.join(pluginData, "action-launchpad-stop-state.json");
  }
  return null;
}

function resolveConversationId(event, transcriptPath) {
  const raw =
    typeof event.conversationId === "string" ? event.conversationId.trim() : "";
  if (raw) return raw;
  return path.resolve(transcriptPath);
}

function loadState(statePath) {
  try {
    if (!fs.existsSync(statePath)) return Object.create(null);
    const st = fs.statSync(statePath);
    if (!st.isFile() || st.size > MAX_STATE_BYTES) return null;
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const clean = Object.create(null);
    for (const [k, v] of Object.entries(parsed)) {
      if (Array.isArray(v)) {
        clean[k] = v.filter((n) => Number.isSafeInteger(n));
      }
    }
    return clean;
  } catch {
    return null;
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
    fs.renameSync(tmpPath, statePath);
    return true;
  } catch {
    if (tmpPath) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup errors
      }
    }
    return false;
  }
}

function writeDiag(statePath, env, info) {
  if (env.ACTION_LAUNCHPAD_STOP_DEBUG !== "1") return;
  try {
    const diagPath = path.join(
      path.dirname(statePath),
      ".action-launchpad-stop-diag.jsonl"
    );
    fs.mkdirSync(path.dirname(diagPath), { recursive: true, mode: 0o700 });
    if (fs.existsSync(diagPath)) {
      const st = fs.statSync(diagPath);
      if (!st.isFile() || st.size >= MAX_DIAG_BYTES) return;
    }
    fs.appendFileSync(diagPath, `${JSON.stringify(info)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
  } catch {
    // Fail-open on diagnostic log errors
  }
}

function toolCallIsDeck(tc) {
  if (!tc || typeof tc !== "object") return false;
  const name = typeof tc.name === "string" ? tc.name : "";
  if (name === "deck_actions") return true;
  if (name !== "call_mcp_tool") return false;
  const args = normalizeArgs(tc.args ?? tc.arguments);
  const toolName = parseArgValue(
    args.ToolName ?? args.toolName ?? args.tool_name
  );
  return toolName === "deck_actions";
}

function isDeckSchemaPath(value) {
  const decoded = parseArgValue(value);
  return (
    typeof decoded === "string" && DECK_SCHEMA_PATH_RE.test(decoded.trim())
  );
}

function hasRecentDeckSchemaRead(segment, lastPlannerIdx) {
  const priorPlanners = [];
  for (let i = 0; i < lastPlannerIdx; i++) {
    if (segment[i].type === "PLANNER_RESPONSE") {
      priorPlanners.push(segment[i]);
    }
  }
  const recent = priorPlanners.slice(-3);
  for (const p of recent) {
    const tcs = Array.isArray(p.tool_calls) ? p.tool_calls : [];
    for (const tc of tcs) {
      if (!tc || tc.name !== "read_file") continue;
      const args = normalizeArgs(tc.args ?? tc.arguments);
      if (isDeckSchemaPath(args.Path ?? args.path)) {
        return true;
      }
    }
  }
  return false;
}

function hasActiveWaitOrDispatch(segment, replyText) {
  if (replyText.includes("sidecar://swarm/swarm_board/")) {
    return true;
  }
  for (const e of segment) {
    if (e.type === "GENERIC" && typeof e.content === "string") {
      if (BG_TASK_STARTED_RE.test(e.content)) {
        return true;
      }
    }
    if (e.type === "PLANNER_RESPONSE" && Array.isArray(e.tool_calls)) {
      for (const tc of e.tool_calls) {
        if (!tc || typeof tc !== "object") continue;
        const name = typeof tc.name === "string" ? tc.name : "";
        const args = normalizeArgs(tc.args ?? tc.arguments);
        if (name === "invoke_subagent" || name === "run_workflow") {
          return true;
        }
        if (name === "schedule" && parseArgValue(args.IsDaemon) !== true) {
          return true;
        }
        if (
          name === "swarm" &&
          String(parseArgValue(args.action ?? "") ?? "").toLowerCase() === "add"
        ) {
          return true;
        }
        if (name === "post_message") {
          const text = String(
            parseArgValue(args.text ?? args.message ?? "") ?? ""
          );
          if (!/\[done\]/i.test(text)) {
            const mentions = [...text.matchAll(/(?:^|\s)@([a-zA-Z0-9_-]+)/g)].map(
              (m) => m[1].toLowerCase()
            );
            if (mentions.some((m) => m !== "coordinator" && m !== "user")) {
              return true;
            }
          }
        }
      }
    }
  }
  return false;
}

function inspectSwarmMembers(event, transcriptPath) {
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
      const monitor = parsed.members.monitor;
      const monitorRunning =
        Boolean(monitor) &&
        typeof monitor === "object" &&
        !Array.isArray(monitor) &&
        monitor.role === "worker" &&
        monitor.killed === false &&
        String(monitor.phase || "").toUpperCase() === "RUNNING";
      const nonMonitorWorkers = Object.entries(parsed.members).filter(
        ([name, m]) =>
          m && typeof m === "object" && !Array.isArray(m) && m.role === "worker" && name !== "monitor"
      );
      const alive = nonMonitorWorkers.filter(
        ([, m]) =>
          m.killed !== true && String(m.phase || "").toUpperCase() !== "KILLED"
      );
      const working = alive.filter(
        ([, m]) => String(m.wake_mode || "").toLowerCase() === "working"
      );
      return {
        hasSwarm: true,
        swarmMonitorOnly: monitorRunning && alive.length === 0,
        swarmWorkersBusy: working.length > 0,
        swarmWorkersParked: alive.length > 0 && working.length === 0,
      };
    } catch {
      // Fail-open on corrupt/unreadable members.json
    }
  }
  return {
    hasSwarm: false,
    swarmMonitorOnly: false,
    swarmWorkersBusy: false,
    swarmWorkersParked: false,
  };
}

function extractUserRequestInner(raw) {
  const lower = raw.toLowerCase();
  const openTag = "<user_request>";
  const closeTag = "</user_request>";
  const start = lower.indexOf(openTag);
  if (start === -1) return raw;
  const contentStart = start + openTag.length;
  const end = lower.indexOf(closeTag, contentStart);
  if (end === -1) return raw.slice(contentStart);
  return raw.slice(contentStart, end);
}

function stripTrailingPunctuation(text) {
  let end = text.length;
  while (end > 0 && TRAILING_PUNCT_CHARS.has(text[end - 1])) {
    end -= 1;
  }
  return text.slice(0, end);
}

function extractCleanUserText(event, tailEntries) {
  let raw =
    typeof event.lastUserInput === "string" ? event.lastUserInput.trim() : "";
  if (!raw) {
    for (let i = tailEntries.length - 1; i >= 0; i--) {
      const e = tailEntries[i];
      if (e.type === "USER_INPUT" && e.source === "USER_EXPLICIT") {
        raw = String(e.content || "").trim();
        break;
      }
    }
  }
  if (!raw) return "";
  const unwrapped = extractUserRequestInner(raw).trim();
  if (unwrapped.length > 200) return "";
  return stripTrailingPunctuation(unwrapped);
}

function isUserPleasantryOrWrapUp(text) {
  if (!text || text.length > 40) return false;
  return PLEASANTRY_RE.test(text) || WRAP_UP_RE.test(text);
}

const MARKDOWN_TRAILING_CHARS = new Set(["*", "_", "`"]);

function trimTrailingMarkdown(text) {
  let end = text.length;
  while (end > 0 && MARKDOWN_TRAILING_CHARS.has(text[end - 1])) {
    end -= 1;
  }
  return text.slice(0, end).trim();
}

function classifyDanglingColon(replyText) {
  if ((replyText.match(/^[ \t]*```/gm) || []).length % 2 === 1) {
    return null;
  }
  const nonEmptyLines = replyText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (nonEmptyLines.length === 0) return null;
  const lastLine = trimTrailingMarkdown(nonEmptyLines[nonEmptyLines.length - 1]);
  if (lastLine.length === 0 || lastLine.length > 160) return null;
  if (!lastLine.endsWith(":") && !lastLine.endsWith("：")) return null;
  if (CLARIFY_LEADIN_RE.test(lastLine)) return "clarify";
  if (DECK_LEADIN_RE.test(lastLine)) return "deck";
  return null;
}

const WRAPPER_TRIM_CHARS = new Set([
  "*", "_", "`", "(", ")", "\uff08", "\uff09", " ", "\t", "\r", "\n",
]);

function trimOuterWrappers(text) {
  let start = 0;
  let end = text.length;
  while (start < end && WRAPPER_TRIM_CHARS.has(text[start])) start += 1;
  while (end > start && WRAPPER_TRIM_CHARS.has(text[end - 1])) end -= 1;
  return text.slice(start, end);
}

function hasExplicitCardCue(replyText) {
  if ((replyText.match(/^[ \t]*```/gm) || []).length % 2 === 1) {
    return false;
  }
  const nonEmptyLines = replyText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (nonEmptyLines.length === 0) return false;
  const rawTail = nonEmptyLines.slice(-2).join("\n");
  if (!rawTail || rawTail.length > 512) return false;
  const tailLines = trimOuterWrappers(rawTail);
  if (!tailLines || tailLines.length > 320) return false;
  return EXPLICIT_CARD_CUE_RE.test(tailLines);
}

function firstPayloadLine(content) {
  if (!content) return "";
  const head = content.length > 1024 ? content.slice(0, 1024) : content;
  for (const rawLine of head.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || STEP_META_HEADER_RE.test(line)) continue;
    return line;
  }
  return "";
}

function isDeckRenderResultContent(content) {
  const firstLine = firstPayloadLine(content);
  return Boolean(firstLine && DECK_RENDER_SUCCESS_LINE_RE.test(firstLine));
}

function extractStepErrorText(step) {
  if (!step || step.error == null) return "";
  if (typeof step.error === "string") return step.error.slice(0, 2048);
  try {
    return JSON.stringify(step.error).slice(0, 2048);
  } catch {
    return String(step.error).slice(0, 2048);
  }
}

function isStepErrorEnvelope(step, content) {
  const hasExplicitErrorField =
    step.status === "ERROR" ||
    (step.error != null &&
      (typeof step.error !== "string" || step.error.trim().length > 0));
  if (hasExplicitErrorField) return true;
  const firstLine = firstPayloadLine(content);
  return Boolean(firstLine && GENERIC_STEP_ERROR_RE.test(firstLine));
}

function isNamedDeckErrorStep(step, content) {
  if (!isStepErrorEnvelope(step, content)) return false;
  const head = content.length > 2048 ? content.slice(0, 2048) : content;
  if (head.includes("deck_actions")) return true;
  return extractStepErrorText(step).includes("deck_actions");
}

function inspectDeckCallStatus(segment) {
  let hasConfirmedSuccess = false;
  let hasUnknownDeckCall = false;
  let lastDeckOutcome = null; // "success" | "failure" | "unknown"

  for (let i = 0; i < segment.length; i++) {
    const e = segment[i];
    if (e.type !== "PLANNER_RESPONSE" || !Array.isArray(e.tool_calls)) {
      continue;
    }
    const deckCalls = e.tool_calls.filter(toolCallIsDeck);
    if (deckCalls.length === 0) continue;

    const onlyDeckCalls = deckCalls.length === e.tool_calls.length;
    let windowSuccess = false;
    let windowError = false;
    for (let j = i + 1; j < segment.length; j++) {
      const next = segment[j];
      if (next.type === "PLANNER_RESPONSE") break;
      if (next.type !== "GENERIC") continue;
      const content = typeof next.content === "string" ? next.content : "";
      if (isDeckRenderResultContent(content)) {
        windowSuccess = true;
        continue;
      }
      if (
        isNamedDeckErrorStep(next, content) ||
        (onlyDeckCalls && isStepErrorEnvelope(next, content))
      ) {
        windowError = true;
      }
    }

    // Confirmed deck_actions render envelope takes precedence so a sibling error or test output
    // in the same mixed-tool window never triggers a duplicate card.
    if (windowSuccess) {
      hasConfirmedSuccess = true;
      lastDeckOutcome = "success";
    } else if (windowError) {
      lastDeckOutcome = "failure";
    } else {
      hasUnknownDeckCall = true;
      lastDeckOutcome = "unknown";
    }
  }

  return {
    hasSuccessfulDeck:
      hasConfirmedSuccess ||
      (hasUnknownDeckCall && lastDeckOutcome !== "failure"),
    hasFailedDeck: !hasConfirmedSuccess && lastDeckOutcome === "failure",
  };
}

function hasSubstantiveToolCall(segment) {
  for (const e of segment) {
    if (e.type !== "PLANNER_RESPONSE" || !Array.isArray(e.tool_calls)) continue;
    for (const tc of e.tool_calls) {
      if (tc && typeof tc.name === "string" && SUBSTANTIVE_TOOLS.has(tc.name)) {
        return true;
      }
    }
  }
  return false;
}

function isPlanModeOnInTurn(turnSlice) {
  let active = false;
  for (const e of turnSlice) {
    const content = typeof e.content === "string" ? e.content : "";
    if (e.type === "SYSTEM_MESSAGE" && e.source === "SYSTEM") {
      if (PLAN_ON_SYS_RE.test(content) || content.includes("[plan review due]")) {
        active = true;
      } else if (PLAN_OFF_RE.test(content)) {
        active = false;
      }
    } else if (e.type === "GENERIC" && PLAN_ON_GENERIC_RE.test(content)) {
      active = true;
    }
  }
  return active;
}

function isExecutionHandoffActiveInTurn(turnSlice) {
  let active = false;
  for (const e of turnSlice) {
    const content = typeof e.content === "string" ? e.content : "";
    if (e.type === "SYSTEM_MESSAGE" && e.source === "SYSTEM") {
      if (PLAN_OFF_RE.test(content)) {
        active = true;
      } else if (
        PLAN_ON_SYS_RE.test(content) ||
        content.includes("[plan review due]")
      ) {
        active = false;
      }
    } else if (e.type === "GENERIC" && PLAN_ON_GENERIC_RE.test(content)) {
      active = false;
    }
  }
  return active;
}

function evaluateStopInner(event, options = {}) {
  const startMs = Date.now();
  const env = options.env ?? process.env;
  if (!event || typeof event !== "object" || Array.isArray(event)) {
    return {};
  }
  if (
    env.ACTION_LAUNCHPAD_DISABLE_HOOK === "1" ||
    env.ACTION_LAUNCHPAD_DISABLE_STOP_HOOK === "1"
  ) {
    return {};
  }
  if (
    typeof event.hookEventName === "string" &&
    event.hookEventName.length > 0 &&
    event.hookEventName !== "Stop"
  ) {
    return {};
  }
  if (event.terminationReason !== "NO_TOOL_CALL") {
    return {};
  }
  if (event.continuationActive === true) {
    return {};
  }
  if (
    event.error != null &&
    (typeof event.error !== "string" || event.error.trim().length > 0)
  ) {
    return {};
  }
  if (AUTOMATION_MARKER_RE.test(String(event.lastUserInput || ""))) {
    return {};
  }

  const statePath = resolveStatePath(event, env);
  if (statePath === null) {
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
    firstEntry.source !== "USER_EXPLICIT"
  ) {
    return {};
  }
  const firstContent = String(firstEntry.content || "");
  if (
    AUTOMATION_MARKER_RE.test(firstContent) ||
    WORKFLOW_CHILD_RE.test(extractUserRequestInner(firstContent))
  ) {
    return {};
  }

  const { entries: tailEntries, tailTruncated, incompleteTail } =
    readTailJsonLines(transcriptPath, stat.size);
  if (incompleteTail || tailEntries.length === 0) {
    return {};
  }

  for (const e of tailEntries) {
    if (e.type === "PLANNER_RESPONSE" && Array.isArray(e.tool_calls)) {
      if (e.tool_calls.some((tc) => tc && tc.name === "finish")) {
        return {};
      }
    }
  }

  let lastUserIdx = -1;
  for (let i = tailEntries.length - 1; i >= 0; i--) {
    const e = tailEntries[i];
    if (e.type === "USER_INPUT" && e.source === "USER_EXPLICIT") {
      lastUserIdx = i;
      break;
    }
  }
  if (
    lastUserIdx >= 0 &&
    AUTOMATION_MARKER_RE.test(String(tailEntries[lastUserIdx].content || ""))
  ) {
    return {};
  }

  const turnSlice =
    lastUserIdx >= 0 ? tailEntries.slice(lastUserIdx + 1) : tailEntries;
  const isExecutionHandoffActive = isExecutionHandoffActiveInTurn(turnSlice);
  const isPlanModeOn = isPlanModeOnInTurn(turnSlice);

  let boundaryIdx = -1;
  for (let i = tailEntries.length - 1; i >= 0; i--) {
    const e = tailEntries[i];
    if (e.type === "USER_INPUT" && e.source === "USER_EXPLICIT") {
      boundaryIdx = i;
      break;
    }
    if (e.type === "SYSTEM_MESSAGE" && e.source === "SYSTEM") {
      const content = typeof e.content === "string" ? e.content : "";
      if (
        PLAN_OFF_RE.test(content) ||
        PLAN_ON_SYS_RE.test(content) ||
        WAKE_BOUNDARY_RE.test(content)
      ) {
        boundaryIdx = i;
        break;
      }
    }
  }
  if (tailTruncated && boundaryIdx < 0) {
    return {};
  }

  const segment =
    boundaryIdx >= 0 ? tailEntries.slice(boundaryIdx + 1) : tailEntries;

  let lastPlannerIdx = -1;
  for (let i = segment.length - 1; i >= 0; i--) {
    if (segment[i].type === "PLANNER_RESPONSE") {
      lastPlannerIdx = i;
      break;
    }
  }
  if (lastPlannerIdx === -1) {
    return {};
  }

  const lastPlanner = segment[lastPlannerIdx];
  if (Array.isArray(lastPlanner.tool_calls) && lastPlanner.tool_calls.length > 0) {
    return {};
  }

  const replyText = String(lastPlanner.content || "").trim();
  if (!replyText) {
    return {};
  }

  if (STEP_B_CLOSING_RE.test(replyText)) {
    return {};
  }
  const deckStatus = inspectDeckCallStatus(segment);
  if (deckStatus.hasSuccessfulDeck) {
    return {};
  }

  const boundaryEntry = boundaryIdx >= 0 ? tailEntries[boundaryIdx] : null;
  const segmentAnchorStepIdx =
    boundaryEntry && Number.isSafeInteger(boundaryEntry.step_index)
      ? boundaryEntry.step_index
      : !tailTruncated && Number.isSafeInteger(lastPlanner.step_index)
        ? lastPlanner.step_index
        : null;
  if (segmentAnchorStepIdx === null) {
    return {};
  }

  const convId = resolveConversationId(event, transcriptPath);
  const state = loadState(statePath);
  if (state === null) {
    return {};
  }
  const seen = Array.isArray(state[convId]) ? state[convId] : [];
  if (seen.includes(segmentAnchorStepIdx)) {
    return {};
  }

  const emitSkip = () => {
    writeDiag(statePath, env, {
      ts: Date.now(),
      decision: "allow_stop",
      tier: null,
      terminationReason: event.terminationReason,
      fullyIdle: event.fullyIdle,
      ms: Date.now() - startMs,
    });
    return {};
  };

  if (hasActiveWaitOrDispatch(segment, replyText)) {
    return emitSkip();
  }

  const swarm = inspectSwarmMembers(event, transcriptPath);
  if (swarm.swarmWorkersBusy) {
    return emitSkip();
  }

  if (event.fullyIdle !== true && !swarm.swarmMonitorOnly) {
    return emitSkip();
  }

  const userText = extractCleanUserText(event, tailEntries);
  if (isUserPleasantryOrWrapUp(userText)) {
    return emitSkip();
  }

  const tailReply = replyText.slice(-300);
  if (WAITING_PROSE_RE.test(tailReply)) {
    return emitSkip();
  }
  const isTerminalClosure = TERMINAL_CLOSURE_RE.test(tailReply);

  const tier1A = hasRecentDeckSchemaRead(segment, lastPlannerIdx);
  const colonKind = classifyDanglingColon(replyText);
  const explicitCardCue = hasExplicitCardCue(replyText);
  const rawMode =
    typeof env.ACTION_LAUNCHPAD_STOP_MODE === "string"
      ? env.ACTION_LAUNCHPAD_STOP_MODE.trim().toLowerCase()
      : "";
  // Unset defaults to balanced; recognized modes honored; misspelled/unknown explicit values fail conservative
  const mode = !rawMode
    ? "balanced"
    : rawMode === "balanced" || rawMode === "standard"
      ? "balanced"
      : rawMode === "aggressive"
        ? "aggressive"
        : "high-confidence";

  let selected = null;
  if (colonKind === "clarify") {
    selected = { tier: "1B-clarify", reason: CLARIFY_OR_DECK_RECOVERY_REASON };
  } else if (isPlanModeOn) {
    return emitSkip();
  } else if (deckStatus.hasFailedDeck && !isTerminalClosure) {
    selected = { tier: "1A-failed", reason: DECK_FAILED_RECOVERY_REASON };
  } else if (tier1A && !isTerminalClosure) {
    selected = { tier: "1A", reason: DECK_RECOVERY_REASON };
  } else if (colonKind === "deck") {
    selected = { tier: "1B-deck", reason: DECK_RECOVERY_REASON };
  } else if (explicitCardCue && !isTerminalClosure) {
    selected = { tier: "1B-cue", reason: DECK_RECOVERY_REASON };
  } else if (replyText.length < 40) {
    return emitSkip();
  } else if (
    isExecutionHandoffActive &&
    replyText.length >= 180 &&
    !isTerminalClosure
  ) {
    selected = { tier: "1C", reason: DECK_RECOVERY_REASON };
  } else if (
    mode === "balanced" &&
    !isTerminalClosure &&
    (replyText.length >= 300 ||
      (replyText.length >= 120 && hasSubstantiveToolCall(segment)))
  ) {
    selected = { tier: "2-balanced", reason: DECK_RECOVERY_REASON };
  } else if (
    mode === "aggressive" &&
    !isTerminalClosure &&
    (replyText.length >= 300 || hasSubstantiveToolCall(segment))
  ) {
    selected = { tier: "2", reason: DECK_RECOVERY_REASON };
  }

  if (!selected) {
    return emitSkip();
  }

  delete state[convId];
  state[convId] = [...seen, segmentAnchorStepIdx];
  if (!saveStateAtomic(statePath, state)) {
    return emitSkip();
  }

  writeDiag(statePath, env, {
    ts: Date.now(),
    decision: "continue",
    tier: selected.tier,
    terminationReason: event.terminationReason,
    fullyIdle: event.fullyIdle,
    ms: Date.now() - startMs,
  });

  return {
    decision: "continue",
    reason: selected.reason,
  };
}

export function evaluateStop(event, options = {}) {
  try {
    return evaluateStopInner(event, options);
  } catch {
    return {};
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    const argvPath = fs.realpathSync(process.argv[1]);
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    if (process.platform === "win32") {
      return argvPath.toLowerCase() === selfPath.toLowerCase();
    }
    return argvPath === selfPath;
  } catch {
    return false;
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
    const result = evaluateStop(event);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch {
    process.stdout.write("{}\n");
  }
}

if (isMainModule()) {
  runCli();
}
