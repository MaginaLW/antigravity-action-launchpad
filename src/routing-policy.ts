import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import path from "node:path";
import {
  atomicModifyJsonFile,
  canonicalPath,
  readFileTextWithRetry,
} from "./fs-safe.ts";

export type RemainingWork =
  | "done"
  | "trivial"
  | "blocked"
  | "single"
  | "multi_step"
  | "unknown";

export type ParallelismKind =
  | "none"
  | "independent"
  | "multi_wave"
  | "unknown";

export type ActiveOrchestrationKind = "none" | "loop" | "swarm";

export interface TaskStateInput {
  remaining?: RemainingWork;
  parallel?: ParallelismKind;
  goalSeed?: string;
  activeOrchestration?: ActiveOrchestrationKind;
  dismissGoal?: boolean;
}

export interface SessionContextSnapshot {
  sessionHash: string;
  userTurns: number;
  activeLoop: boolean;
  activeSwarm: boolean;
  protectedRepo: boolean;
  ts: number;
  ambiguous?: boolean;
}

export interface LedgerGoalRecord {
  lastShownTurn: number;
  lastShownSeq: number;
  shownCount: number;
  dismissed?: boolean;
  updatedAt: number;
}

export interface LedgerSessionBucket {
  callSeq: number;
  updatedAt: number;
  goals: Record<string, LedgerGoalRecord>;
}

export interface OrchestrationLedger {
  sessions: Record<string, LedgerSessionBucket>;
}

export interface OrchestrationSuggestion {
  id: string;
  kind: "loop" | "swarm" | "combined_loop_swarm";
  topology: "T0_serial" | "T1_parallel" | "T2_swarm";
  label: string;
  sublabel: string;
  badge: string;
  skill?: string;
  prompt: string;
  hint: string;
  why: string;
  disclosure: string;
  copyCommand?: string;
  sessionHash: string;
  goalFingerprint: string;
  dismissToken: string;
  protectedLocalOnly: boolean;
}

export interface RoutingEvaluation {
  hasTaskState: boolean;
  remaining: RemainingWork;
  parallel: ParallelismKind;
  rawEligibleLoop: boolean;
  rawEligibleSwarm: boolean;
  decision:
    | "none"
    | "loop"
    | "swarm"
    | "combined_loop_swarm"
    | "model_extracted";
  suppressedReason: string | null;
  goalFingerprint: string;
  suggestion: OrchestrationSuggestion | null;
  filteredActions: NormalizedActionLike[];
}

export interface NormalizedActionLike {
  id: string;
  label: string;
  sublabel?: string;
  badge?: string;
  skill?: string;
  prompt: string;
  tone?: "primary" | "neutral" | "ghost" | "danger";
  hint?: string;
  why?: string;
  spawnNew?: boolean;
  appliesToggles?: boolean;
  requireToggles?: boolean;
}

const CONTEXT_TTL_MS = 30_000;
const COOLDOWN_TURNS = 3;
const MAX_LEDGER_SESSIONS = 64;
const MAX_GOALS_PER_SESSION = 32;
const MAX_FILE_BYTES = 512 * 1024;

// Process-local fallback ledger when PLUGIN_DATA is absent (never writes to shared /tmp or workspace)
const MEMORY_LEDGER: OrchestrationLedger = { sessions: Object.create(null) };

const VALID_REMAINING = new Set<RemainingWork>([
  "done",
  "trivial",
  "blocked",
  "single",
  "multi_step",
  "unknown",
]);
const VALID_PARALLEL = new Set<ParallelismKind>([
  "none",
  "independent",
  "multi_wave",
  "unknown",
]);
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,32}$/;
const FORBIDDEN_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "valueOf",
  "hasOwnProperty",
]);

const EXPLICIT_ORCH_PROMPT_RE =
  /(?:(?:启用|启动|使用|开启|继续|切换到|run|start|launch|invoke|enable|continue\s+with)\s+[`'"]?autonomous-loop\b|\bt2_swarm\b)/i;

const DISMISS_SECRET = randomBytes(32);

function cleanText(value?: string): string {
  return value ? value.replace(/\s+/g, " ").trim() : "";
}

export function isSafeIdentifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    SAFE_ID_RE.test(value) &&
    !FORBIDDEN_KEYS.has(value)
  );
}

export function hashKey(raw: string): string {
  return createHash("sha256").update(raw).digest("hex").slice(0, 12);
}

/**
 * Deterministic 1-to-1 invocation correlation key matching pre-tool-context-hook.mjs.
 * Returns null if the call carries no distinguishing fields.
 */
export function computeCallCorrelationKey(args: {
  heading?: string;
  actions?: Array<{ id?: string; label?: string }>;
  taskState?: TaskStateInput;
}): string | null {
  const norm = (v?: string) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().toLowerCase() : "");
  const heading = norm(args.heading);
  const actions = Array.isArray(args.actions)
    ? args.actions
        .filter((a) => a && typeof a === "object")
        .map((a) => `${norm(a.id)}:${norm(a.label)}`)
        .join("|")
    : "";
  const ts = args.taskState ?? {};
  const tsPart = `${norm(ts.remaining)}:${norm(ts.parallel)}:${norm(ts.goalSeed)}`;
  const rawKey = `${heading}||${actions}||${tsPart}`;
  if (rawKey === "||||::") return null;
  return `corr_${hashKey(rawKey)}`;
}

export function createDismissToken(
  sessionHash: string,
  goalFingerprint: string,
  secret: Buffer = DISMISS_SECRET
): string {
  return createHmac("sha256", secret)
    .update(`${sessionHash}:${goalFingerprint}`)
    .digest("hex")
    .slice(0, 24);
}

export function verifyDismissToken(
  sessionHash: string,
  goalFingerprint: string,
  token: string,
  secret: Buffer = DISMISS_SECRET
): boolean {
  if (typeof token !== "string" || !/^[a-f0-9]{24}$/i.test(token)) {
    return false;
  }
  const expected = createDismissToken(sessionHash, goalFingerprint, secret);
  const a = Buffer.from(token.toLowerCase(), "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function normalizeGoalForFingerprint(raw: string): string {
  return raw
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function computeGoalFingerprint(
  goalSeed: string,
  actions: NormalizedActionLike[],
  kind: "loop" | "swarm" | "combined_loop_swarm"
): string {
  const seed = normalizeGoalForFingerprint(cleanText(goalSeed));
  const base =
    seed ||
    normalizeGoalForFingerprint(
      actions
        .filter((a) => a.tone !== "ghost")
        .slice(0, 2)
        .map((a) => cleanText(a.label))
        .join(" ")
    ) ||
    "default";
  return `v2_${kind.slice(0, 4)}_${hashKey(`${kind}:${base}`)}`;
}

function isFreshSnapshot(
  snap: unknown,
  nowMs: number,
  ttlMs: number
): snap is SessionContextSnapshot {
  if (!snap || typeof snap !== "object" || Array.isArray(snap)) return false;
  const s = snap as Record<string, unknown>;
  if (typeof s.ts !== "number" || !Number.isFinite(s.ts)) return false;
  if (nowMs - s.ts > ttlMs || s.ts - nowMs > 5_000) return false;
  if (!isSafeIdentifier(s.sessionHash)) return false;
  return (
    typeof s.userTurns === "number" &&
    Number.isFinite(s.userTurns) &&
    s.userTurns >= 0 &&
    typeof s.activeLoop === "boolean" &&
    typeof s.activeSwarm === "boolean" &&
    typeof s.protectedRepo === "boolean"
  );
}

/**
 * Load fresh, correlated session context without ever borrowing an unrelated session's context.
 * Priority:
 *  1. Exact 1-to-1 `callCorrelationKey` match in `byCorr` (eliminates cross-session & same-CWD races
 *     even when the MCP server process cwd is the plugin root). If two distinct sessions collided on
 *     the exact same correlation key, fails CLOSED (`ambiguous: true`, `protectedRepo: anyProtected`).
 *  2. Exact canonical/logical `byCwd` match when server cwd matches workspace (preserves `ambiguous: true`
 *     if two distinct sessions concurrently shared that cwd).
 *  3. Otherwise returns `null` (NEVER adopts an uncorrelated single-candidate entry from another session).
 */
export function loadSessionContext(
  dataDir: string | null,
  cwd: string = process.cwd(),
  nowMs: number = Date.now(),
  correlationKey: string | null = null
): SessionContextSnapshot | null {
  if (!dataDir) return null;
  try {
    const filePath = path.join(dataDir, "session-context.json");
    const raw = readFileTextWithRetry(filePath, MAX_FILE_BYTES);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }

    if (
      correlationKey &&
      parsed.byCorr &&
      typeof parsed.byCorr === "object" &&
      !Array.isArray(parsed.byCorr) &&
      Object.hasOwn(parsed.byCorr, correlationKey)
    ) {
      const entry = parsed.byCorr[correlationKey];
      if (
        entry &&
        typeof entry === "object" &&
        typeof entry.ts === "number" &&
        nowMs - entry.ts <= CONTEXT_TTL_MS &&
        entry.ts - nowMs <= 5_000
      ) {
        if (entry.conflict === true) {
          return {
            sessionHash: "ambiguous",
            userTurns: 0,
            activeLoop: Boolean(entry.anyActiveLoop),
            activeSwarm: Boolean(entry.anyActiveSwarm),
            protectedRepo: Boolean(entry.anyProtected),
            ts: nowMs,
            ambiguous: true,
          };
        }
        if (isFreshSnapshot(entry.snapshot, nowMs, CONTEXT_TTL_MS)) {
          return entry.snapshot;
        }
      }
    }

    const byCwd =
      parsed.byCwd && typeof parsed.byCwd === "object" && !Array.isArray(parsed.byCwd)
        ? (parsed.byCwd as Record<string, unknown>)
        : null;
    if (!byCwd) return null;

    const canonKey = hashKey(canonicalPath(cwd).toLowerCase());
    const logicalKey = hashKey(path.resolve(cwd).toLowerCase());
    for (const key of [canonKey, logicalKey]) {
      if (Object.hasOwn(byCwd, key)) {
        const matched = byCwd[key];
        if (isFreshSnapshot(matched, nowMs, CONTEXT_TTL_MS)) {
          return matched;
        }
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function createEmptyLedger(): OrchestrationLedger {
  return { sessions: Object.create(null) };
}

export function parseLedger(raw: string | null): OrchestrationLedger {
  const out = createEmptyLedger();
  if (!raw) return out;
  try {
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== "object" ||
      !parsed.sessions ||
      typeof parsed.sessions !== "object" ||
      Array.isArray(parsed.sessions)
    ) {
      return out;
    }
    for (const [sid, rawBucket] of Object.entries(parsed.sessions)) {
      if (!isSafeIdentifier(sid) || !rawBucket || typeof rawBucket !== "object" || Array.isArray(rawBucket)) {
        continue;
      }
      const b = rawBucket as Record<string, unknown>;
      // Support both v2 bucket shape ({ callSeq, updatedAt, goals }) and v1 flat goal map
      const rawGoals =
        b.goals && typeof b.goals === "object" && !Array.isArray(b.goals)
          ? (b.goals as Record<string, unknown>)
          : b;
      const goals: Record<string, LedgerGoalRecord> = Object.create(null);
      let maxUpdated = typeof b.updatedAt === "number" && Number.isFinite(b.updatedAt) ? b.updatedAt : 0;
      for (const [fp, rawRec] of Object.entries(rawGoals)) {
        if (!isSafeIdentifier(fp) || !rawRec || typeof rawRec !== "object" || Array.isArray(rawRec)) {
          continue;
        }
        const r = rawRec as Record<string, unknown>;
        const updatedAt = typeof r.updatedAt === "number" && Number.isFinite(r.updatedAt) ? r.updatedAt : 0;
        if (updatedAt > maxUpdated) maxUpdated = updatedAt;
        goals[fp] = {
          lastShownTurn:
            typeof r.lastShownTurn === "number" && Number.isFinite(r.lastShownTurn)
              ? Math.max(0, Math.floor(r.lastShownTurn))
              : 0,
          lastShownSeq:
            typeof r.lastShownSeq === "number" && Number.isFinite(r.lastShownSeq)
              ? Math.max(0, Math.floor(r.lastShownSeq))
              : 0,
          shownCount:
            typeof r.shownCount === "number" && Number.isFinite(r.shownCount)
              ? Math.max(0, Math.floor(r.shownCount))
              : 0,
          dismissed: Boolean(r.dismissed),
          updatedAt,
        };
      }
      out.sessions[sid] = {
        callSeq:
          typeof b.callSeq === "number" && Number.isFinite(b.callSeq)
            ? Math.max(0, Math.floor(b.callSeq))
            : 0,
        updatedAt: maxUpdated,
        goals,
      };
    }
  } catch {
    // Fail-open with empty null-prototype ledger
  }
  return out;
}

function pruneLedger(ledger: OrchestrationLedger): OrchestrationLedger {
  const pruned = createEmptyLedger();
  const sortedSessions = Object.entries(ledger.sessions)
    .filter(([sid]) => isSafeIdentifier(sid))
    .sort((a, b) => (a[1].updatedAt || 0) - (b[1].updatedAt || 0))
    .slice(-MAX_LEDGER_SESSIONS);

  for (const [sid, bucket] of sortedSessions) {
    const sortedGoals = Object.entries(bucket.goals)
      .filter(([fp]) => isSafeIdentifier(fp))
      .sort((a, b) => (a[1].updatedAt || 0) - (b[1].updatedAt || 0))
      .slice(-MAX_GOALS_PER_SESSION);
    const cleanGoals: Record<string, LedgerGoalRecord> = Object.create(null);
    for (const [fp, rec] of sortedGoals) {
      cleanGoals[fp] = rec;
    }
    pruned.sessions[sid] = {
      callSeq: bucket.callSeq,
      updatedAt: bucket.updatedAt,
      goals: cleanGoals,
    };
  }
  return pruned;
}

export function loadLedger(dataDir: string | null): OrchestrationLedger {
  if (!dataDir) return createEmptyLedger();
  const filePath = path.join(dataDir, "orchestration-ledger.json");
  return parseLedger(readFileTextWithRetry(filePath, MAX_FILE_BYTES));
}

export function saveLedgerAtomic(
  dataDir: string | null,
  ledger: OrchestrationLedger
): boolean {
  if (!dataDir) return false;
  const filePath = path.join(dataDir, "orchestration-ledger.json");
  const res = atomicModifyJsonFile(
    filePath,
    MAX_FILE_BYTES,
    parseLedger,
    () => ({ next: pruneLedger(ledger), shouldWrite: true })
  );
  return res.ok;
}

/**
 * Persist explicit dismissal inside a cross-process NTFS-locked transaction.
 * Enforces strict identifier validation, null-prototype safety, server-issued dismissToken
 * verification, and requires an existing ledger entry (never creates phantom entries).
 */
export function dismissGoalInLedger(
  dataDir: string | null,
  sessionHash: string,
  goalFingerprint: string,
  options: {
    dismissToken?: string;
    requireToken?: boolean;
    requireExistingEntry?: boolean;
    secret?: Buffer;
    nowMs?: number;
  } = {}
): { ok: boolean; reason?: string } {
  if (!isSafeIdentifier(sessionHash) || !isSafeIdentifier(goalFingerprint)) {
    return { ok: false, reason: "invalid_identifier" };
  }
  const requireToken = options.requireToken ?? true;
  if (requireToken) {
    if (
      !options.dismissToken ||
      !verifyDismissToken(sessionHash, goalFingerprint, options.dismissToken, options.secret)
    ) {
      return { ok: false, reason: "invalid_token" };
    }
  }
  const requireExisting = options.requireExistingEntry ?? true;
  const nowMs = options.nowMs ?? Date.now();

  const applyDismiss = (ledger: OrchestrationLedger): { ok: boolean; reason?: string; changed: boolean } => {
    const bucket = Object.hasOwn(ledger.sessions, sessionHash)
      ? ledger.sessions[sessionHash]
      : null;
    const existing =
      bucket && Object.hasOwn(bucket.goals, goalFingerprint)
        ? bucket.goals[goalFingerprint]
        : null;
    if (requireExisting && !existing) {
      return { ok: false, reason: "unknown_goal", changed: false };
    }
    const nextBucket: LedgerSessionBucket = bucket ?? {
      callSeq: 0,
      updatedAt: nowMs,
      goals: Object.create(null),
    };
    const prev = existing ?? {
      lastShownTurn: 0,
      lastShownSeq: nextBucket.callSeq,
      shownCount: 0,
      updatedAt: nowMs,
    };
    nextBucket.goals[goalFingerprint] = {
      ...prev,
      dismissed: true,
      updatedAt: nowMs,
    };
    nextBucket.updatedAt = nowMs;
    ledger.sessions[sessionHash] = nextBucket;
    return { ok: true, changed: true };
  };

  // In-memory single-process fallback when PLUGIN_DATA is absent (R2-BUG7 fix: never fails UI dismiss)
  if (!dataDir) {
    const memRes = applyDismiss(MEMORY_LEDGER);
    if (memRes.ok && memRes.changed) {
      MEMORY_LEDGER.sessions = pruneLedger(MEMORY_LEDGER).sessions;
    }
    return memRes.ok ? { ok: true } : { ok: false, reason: memRes.reason };
  }

  const filePath = path.join(dataDir, "orchestration-ledger.json");
  let failureReason: string | undefined;
  const res = atomicModifyJsonFile(
    filePath,
    MAX_FILE_BYTES,
    parseLedger,
    (ledger) => {
      const outcome = applyDismiss(ledger);
      if (!outcome.ok) {
        failureReason = outcome.reason;
        return { next: ledger, shouldWrite: false };
      }
      return { next: pruneLedger(ledger), shouldWrite: outcome.changed };
    }
  );

  if (failureReason) return { ok: false, reason: failureReason };
  return res.ok ? { ok: true } : { ok: false, reason: "io_error" };
}

export function isExplicitOrchestrationAction(a: NormalizedActionLike): boolean {
  if (a.tone === "ghost") return false;
  const skill = (a.skill ?? "").toLowerCase();
  if (skill === "autonomous-loop") return true;
  const badge = (a.badge ?? "").toLowerCase();
  if (badge.includes("autonomous-loop") || badge.includes("t2_swarm")) {
    return true;
  }
  return EXPLICIT_ORCH_PROMPT_RE.test(a.prompt || "");
}

function buildThreeFieldSeedPrompt(params: {
  kind: "loop" | "swarm" | "combined_loop_swarm";
  topology: "T0_serial" | "T1_parallel" | "T2_swarm";
  goal: string;
  protectedRepo: boolean;
  isZh: boolean;
}): string {
  const { kind, topology, goal, protectedRepo, isZh } = params;
  if (isZh) {
    const boundary = protectedRepo
      ? "受保护仓仅本地推进（await_owner_ship），禁止自动推送/合并与外部第三方 API"
      : "沿用既有边界，破坏性、部署或外部推送操作需另行确认";
    if (kind === "swarm" && topology === "T1_parallel") {
      return `使用 invoke_subagent 按互斥写域并行推进：${goal}。\n目标终点：${goal}；建议拓扑：T1_parallel（并行子代理）；保守边界：${boundary}。`;
    }
    const topoLabel =
      topology === "T2_swarm"
        ? "T2_swarm（显式用户授权多代理协作）"
        : topology === "T1_parallel"
          ? "T1_parallel（独立模块并行）"
          : "T0_serial（单主线连续推进）";
    return `启用 autonomous-loop 推进：${goal}。\n目标终点：${goal}；建议拓扑：${topoLabel}；保守边界：${boundary}（由 Stage 0 核验并冻结契约，不构成外发或部署空白授权）。`;
  }

  const boundary = protectedRepo
    ? "Protected repo local-only (await_owner_ship); no auto-push/merge or external third-party APIs"
    : "Preserve existing constraints; destructive, deploy, and external-push actions require explicit approval";
  if (kind === "swarm" && topology === "T1_parallel") {
    return `Use invoke_subagent with disjoint write scopes to run in parallel: ${goal}.\nObjective: ${goal}; Topology: T1_parallel (parallel subagents); Boundary: ${boundary}.`;
  }
  const topoLabel =
    topology === "T2_swarm"
      ? "T2_swarm (explicit user-authorized multi-agent board)"
      : topology === "T1_parallel"
        ? "T1_parallel (independent parallel workstreams)"
        : "T0_serial (continuous serial execution)";
  return `Start autonomous-loop for: ${goal}.\nObjective: ${goal}; Topology: ${topoLabel}; Boundary: ${boundary} (Stage 0 verifies and freezes contract; no blank external-write or deploy authorization).`;
}

function synthesizeSuggestion(params: {
  kind: "loop" | "swarm" | "combined_loop_swarm";
  remaining: RemainingWork;
  parallel: ParallelismKind;
  goalSeed: string;
  actions: NormalizedActionLike[];
  protectedRepo: boolean;
  isZh: boolean;
  sessionHash: string;
  goalFingerprint: string;
  secret?: Buffer;
}): OrchestrationSuggestion {
  const {
    kind,
    parallel,
    goalSeed,
    actions,
    protectedRepo,
    isZh,
    sessionHash,
    goalFingerprint,
    secret,
  } = params;
  const fallbackGoal =
    cleanText(goalSeed) ||
    cleanText(actions.find((a) => a.tone !== "ghost")?.label) ||
    (isZh ? "剩余任务" : "remaining work");

  const topology: "T0_serial" | "T1_parallel" | "T2_swarm" =
    parallel === "multi_wave"
      ? "T2_swarm"
      : parallel === "independent"
        ? kind === "combined_loop_swarm"
          ? "T2_swarm"
          : "T1_parallel"
        : "T0_serial";

  const prompt = buildThreeFieldSeedPrompt({
    kind,
    topology,
    goal: fallbackGoal,
    protectedRepo,
    isZh,
  });

  const dismissToken = createDismissToken(sessionHash, goalFingerprint, secret);
  // Only expose raw `/swarm` copy affordance on T2_swarm in non-protected repos
  // (T1_parallel uses invoke_subagent, and protected repos must preserve local-only seed boundaries).
  const allowSwarmCopy = topology === "T2_swarm" && !protectedRepo;

  if (kind === "combined_loop_swarm") {
    return {
      id: "al-orch-combined",
      kind,
      topology,
      label: isZh ? "自动迭代 + Swarm 多代理协作" : "Autonomous Loop + Swarm",
      sublabel: isZh
        ? protectedRepo
          ? `受保护仓仅本地推进 · ${topology}`
          : `连续推进并按 ${topology} 并行协作`
        : protectedRepo
          ? `Protected repo local-only · ${topology}`
          : `Hands-off loop with ${topology} multi-agent collaboration`,
      badge: isZh ? "技能 · autonomous-loop · Swarm" : "Skill · autonomous-loop · Swarm",
      skill: "autonomous-loop",
      prompt,
      hint: isZh
        ? `点击后显式启动 autonomous-loop（${topology}），由 Stage 0 核验并冻结契约后协调多代理并行完成：${fallbackGoal}。`
        : `Explicitly starts autonomous-loop (${topology}); Stage 0 verifies and freezes the contract before coordinating parallel agents for: ${fallbackGoal}.`,
      why: isZh
        ? "后续同时存在多阶段步骤与可并行/跨角色工作流，合并为单一控制环+多代理入口，避免反复手工接力。"
        : "Multiple remaining phases plus parallel/cross-role work fit one unified loop + multi-agent handoff instead of manual turn-by-turn steering.",
      disclosure: isZh
        ? protectedRepo
          ? "受保护仓仅本地推进（await_owner_ship），禁止自动推送/合并与外部第三方 API，外发操作仍需另行授权。"
          : "将启动多代理并行推进，破坏性、部署与外部推送操作仍保留人工审批。"
        : protectedRepo
          ? "Protected repo local-only (await_owner_ship); no auto-push/merge or external third-party APIs."
          : "Runs multiple agents in parallel; destructive, deploy, and external-push actions remain approval-gated.",
      ...(allowSwarmCopy ? { copyCommand: "/swarm" } : {}),
      sessionHash,
      goalFingerprint,
      dismissToken,
      protectedLocalOnly: protectedRepo,
    };
  }

  if (kind === "swarm") {
    const isBoard = topology === "T2_swarm";
    return {
      id: isBoard ? "al-orch-swarm" : "al-orch-parallel",
      kind,
      topology,
      label: isZh
        ? isBoard
          ? "Swarm 多代理波次协作"
          : "并行子代理拆分推进"
        : isBoard
          ? "Swarm Multi-Agent Collaboration"
          : "Run Parallel Subagents",
      sublabel: isZh
        ? protectedRepo
          ? isBoard
            ? "受保护仓仅本地 T2_swarm 协作"
            : "受保护仓仅本地并行子代理"
          : isBoard
            ? "经 autonomous-loop (T2_swarm) 显式启动协作看板"
            : "按互斥写域并行推进独立工作流"
        : protectedRepo
          ? isBoard
            ? "Protected repo local-only T2_swarm"
            : "Protected repo local-only subagents"
          : isBoard
            ? "Explicit T2_swarm handoff via autonomous-loop"
            : "Dispatch independent workstreams with disjoint scopes",
      badge: isZh
        ? isBoard
          ? "Swarm · T2_swarm"
          : "并行 · subagent"
        : isBoard
          ? "Swarm · T2_swarm"
          : "Parallel · subagent",
      ...(isBoard ? { skill: "autonomous-loop" } : {}),
      prompt,
      hint: isZh
        ? isBoard
          ? `点击后显式授权经 autonomous-loop Stage 0 启动 T2_swarm 多代理协作完成：${fallbackGoal}。`
          : `使用 invoke_subagent 按互斥写域并行完成独立工作流：${fallbackGoal}。`
        : isBoard
          ? `Explicitly authorizes autonomous-loop Stage 0 to launch a T2_swarm multi-agent board for: ${fallbackGoal}.`
          : `Dispatches parallel subagents with disjoint write scopes for: ${fallbackGoal}.`,
      why: isZh
        ? isBoard
          ? "跨角色/多波次任务需要共享协作看板与明确角色分工，一键授权即可安全进入原生 Swarm。"
          : "存在 2 路以上独立工作流，并行拆分可显著缩短交付周期。"
        : isBoard
          ? "Cross-role multi-wave work benefits from a shared Swarm board; explicit click authorizes native swarm safely via Stage 0."
          : "Two or more independent workstreams can execute concurrently with clear wall-clock savings.",
      disclosure: isZh
        ? protectedRepo
          ? "受保护仓仅本地推进（await_owner_ship），禁止自动推送/合并与外部第三方 API。"
          : isBoard
            ? "点击即视为明确授权多代理协作；Stage 0 仍会冻结边界，不自动执行部署或外发。"
            : "将并发派发子代理（继承当前或更轻模型档位），写域互斥。"
        : protectedRepo
          ? "Protected repo local-only (await_owner_ship); no auto-push/merge or external third-party APIs."
          : isBoard
            ? "Clicking explicitly authorizes multi-agent collaboration; Stage 0 still freezes boundaries without blank deploy/push authority."
            : "Spawns concurrent subagents (same or lighter tier) with disjoint write scopes.",
      ...(allowSwarmCopy ? { copyCommand: "/swarm" } : {}),
      sessionHash,
      goalFingerprint,
      dismissToken,
      protectedLocalOnly: protectedRepo,
    };
  }

  return {
    id: "al-orch-loop",
    kind: "loop",
    topology,
    label: isZh ? "自动迭代连续推进" : "Continue with Autonomous Loop",
    sublabel: isZh
      ? protectedRepo
        ? "受保护仓仅本地推进 · Stage 0 冻结契约"
        : "多步骤连续推进直至验收收口"
      : protectedRepo
        ? "Protected repo local-only · Stage 0 contract"
        : "Multi-step hands-off execution until verified",
    badge: isZh ? "技能 · autonomous-loop" : "Skill · autonomous-loop",
    skill: "autonomous-loop",
    prompt,
    hint: isZh
      ? `启用 autonomous-loop，先在 Stage 0 核验并冻结契约，随后连续推进并验证：${fallbackGoal}。`
      : `Starts autonomous-loop; Stage 0 verifies and freezes the contract before executing and verifying: ${fallbackGoal}.`,
    why: isZh
      ? "后续仍有多步可自动推进与验证的工作，开启外层控制环可减少逐轮手动催办。"
      : "Multiple automatable steps and checks remain; an outer control loop avoids manual turn-by-turn steering.",
    disclosure: isZh
      ? protectedRepo
        ? "受保护仓仅本地推进（await_owner_ship），禁止自动推送/合并与外部第三方 API。"
        : "Stage 0 会先核验目标与停止条件，外发、部署与删分支仍需人工确认。"
      : protectedRepo
        ? "Protected repo local-only (await_owner_ship); no auto-push/merge or external third-party APIs."
        : "Stage 0 verifies goal and stop criteria; external push, deploy, and branch deletion remain approval-gated.",
    sessionHash,
    goalFingerprint,
    dismissToken,
    protectedLocalOnly: protectedRepo,
  };
}

export function evaluateOrchestrationPolicy(params: {
  mode: "pills" | "approval";
  taskState?: TaskStateInput;
  actions: NormalizedActionLike[];
  sessionContext: SessionContextSnapshot | null;
  ledger: OrchestrationLedger;
  isZh: boolean;
  killSwitch?: boolean;
  nowMs?: number;
  secret?: Buffer;
}): { evaluation: RoutingEvaluation; ledgerDirty: boolean } {
  const {
    mode,
    taskState,
    actions,
    sessionContext,
    ledger,
    isZh,
    killSwitch = false,
    nowMs = Date.now(),
    secret,
  } = params;

  const rawRem = taskState?.remaining;
  const rawPar = taskState?.parallel;
  const remaining: RemainingWork =
    rawRem && VALID_REMAINING.has(rawRem) ? rawRem : "unknown";
  const parallel: ParallelismKind =
    rawPar && VALID_PARALLEL.has(rawPar) ? rawPar : "unknown";
  const hasTaskState = Boolean(
    taskState &&
      ((rawRem && VALID_REMAINING.has(rawRem)) ||
        (rawPar && VALID_PARALLEL.has(rawPar)))
  );
  const goalSeed = cleanText(taskState?.goalSeed);
  const sessionHash = isSafeIdentifier(sessionContext?.sessionHash)
    ? sessionContext!.sessionHash
    : "standalone";
  const userTurns = sessionContext?.userTurns ?? 0;
  const protectedRepo = Boolean(sessionContext?.protectedRepo);

  // Extract explicit model-authored orchestration candidates so EVERY orchestration path obeys ONE policy gate
  const modelOrchCandidates: NormalizedActionLike[] = [];
  const tacticalActions: NormalizedActionLike[] = [];
  for (const a of actions) {
    if (isExplicitOrchestrationAction(a)) {
      modelOrchCandidates.push(a);
    } else {
      tacticalActions.push(a);
    }
  }
  const hasModelOrch = modelOrchCandidates.length > 0;
  // If stripping orchestration would leave an empty card, substitute a safe non-orchestration tactical row
  // so hard-suppressed orchestration NEVER survives execution (R2-BUG5 fix).
  const safeFilteredActions: NormalizedActionLike[] =
    tacticalActions.length > 0
      ? tacticalActions
      : [
          {
            id: "al-safe-status",
            label: isZh ? "查看当前状态与下一步" : "Inspect current status",
            sublabel: isZh ? "只读确认当前进度" : "Read-only progress check",
            prompt: isZh
              ? "请只读汇报当前进度与下一步可选方案。"
              : "Give a read-only summary of current progress and next options.",
            tone: "neutral",
          },
        ];

  const ensureBucket = (): LedgerSessionBucket => {
    if (!Object.hasOwn(ledger.sessions, sessionHash)) {
      ledger.sessions[sessionHash] = {
        callSeq: 0,
        updatedAt: nowMs,
        goals: Object.create(null),
      };
    }
    const b = ledger.sessions[sessionHash];
    b.callSeq += 1;
    b.updatedAt = nowMs;
    return b;
  };

  const makeSuppressed = (
    suppressedReason: string,
    stripModelOrch: boolean,
    rawEligibleLoop = false,
    rawEligibleSwarm = false,
    goalFingerprint = "none",
    ledgerDirty = false
  ): { evaluation: RoutingEvaluation; ledgerDirty: boolean } => ({
    evaluation: {
      hasTaskState,
      remaining,
      parallel,
      rawEligibleLoop,
      rawEligibleSwarm,
      decision: "none",
      suppressedReason,
      goalFingerprint,
      suggestion: null,
      filteredActions: stripModelOrch ? safeFilteredActions : actions,
    },
    ledgerDirty,
  });

  if (killSwitch) {
    return makeSuppressed("kill_switch", true);
  }
  if (mode === "approval") {
    return makeSuppressed("approval_mode", true);
  }
  if (sessionContext?.ambiguous) {
    return makeSuppressed("ambiguous_session", true);
  }

  const loopActive =
    Boolean(sessionContext?.activeLoop) ||
    taskState?.activeOrchestration === "loop";
  const swarmActive =
    Boolean(sessionContext?.activeSwarm) ||
    taskState?.activeOrchestration === "swarm";

  if (loopActive) {
    return makeSuppressed("active_loop", true);
  }
  if (swarmActive) {
    return makeSuppressed("active_swarm", true);
  }

  if (!hasTaskState || remaining === "unknown") {
    // Unknown semantic state suppresses automatic synthesis; if model explicitly authored one,
    // still normalize protected boundaries by routing through trusted template only if safe.
    if (!hasModelOrch) {
      return makeSuppressed("unknown", false);
    }
  }
  if (remaining === "done" || remaining === "trivial" || remaining === "blocked") {
    return makeSuppressed(remaining, true);
  }

  const rawEligibleLoop =
    remaining === "multi_step" ||
    (remaining === "single" && userTurns >= 3) ||
    (hasModelOrch &&
      modelOrchCandidates.some((a) => {
        const sk = (a.skill ?? "").toLowerCase();
        const bg = (a.badge ?? "").toLowerCase();
        const pr = (a.prompt ?? "").toLowerCase();
        return (
          sk === "autonomous-loop" ||
          bg.includes("autonomous-loop") ||
          pr.includes("autonomous-loop")
        );
      }));
  const rawEligibleSwarm =
    parallel === "independent" ||
    parallel === "multi_wave" ||
    (hasModelOrch &&
      modelOrchCandidates.some((a) => {
        const bg = (a.badge ?? "").toLowerCase();
        const pr = (a.prompt ?? "").toLowerCase();
        return bg.includes("t2_swarm") || pr.includes("t2_swarm");
      }));

  if (!rawEligibleLoop && !rawEligibleSwarm) {
    return makeSuppressed("below_threshold", hasModelOrch);
  }

  const kind: "loop" | "swarm" | "combined_loop_swarm" =
    rawEligibleLoop && rawEligibleSwarm
      ? "combined_loop_swarm"
      : rawEligibleLoop
        ? "loop"
        : "swarm";
  const effectiveGoalSeed =
    goalSeed || (hasModelOrch ? cleanText(modelOrchCandidates[0].label) : "");
  const goalFingerprint = computeGoalFingerprint(
    effectiveGoalSeed,
    tacticalActions.length > 0 ? tacticalActions : actions,
    kind
  );

  const bucket = ensureBucket();
  const existingRecord = Object.hasOwn(bucket.goals, goalFingerprint)
    ? bucket.goals[goalFingerprint]
    : undefined;

  // Explicit model-supplied dismissal persists immediately and strips model-authored orchestration too
  if (taskState?.dismissGoal === true) {
    bucket.goals[goalFingerprint] = {
      lastShownTurn: userTurns,
      lastShownSeq: bucket.callSeq,
      shownCount: existingRecord?.shownCount ?? 0,
      dismissed: true,
      updatedAt: nowMs,
    };
    return makeSuppressed(
      "dismissed",
      true,
      rawEligibleLoop,
      rawEligibleSwarm,
      goalFingerprint,
      true
    );
  }

  // Persisted dismissal is non-bypassable even by model-authored orchestration
  if (existingRecord?.dismissed) {
    return makeSuppressed(
      "dismissed",
      true,
      rawEligibleLoop,
      rawEligibleSwarm,
      goalFingerprint,
      true
    );
  }

  // Same-turn retry deduplication (M4): if exact same turn > 0, allow re-rendering without burning shownCount
  const isSameTurnRetry =
    Boolean(existingRecord) &&
    userTurns > 0 &&
    existingRecord!.lastShownTurn === userTurns;

  if (existingRecord && !isSameTurnRetry) {
    if (existingRecord.shownCount >= 2) {
      return makeSuppressed(
        "ignored_twice",
        true,
        rawEligibleLoop,
        rawEligibleSwarm,
        goalFingerprint,
        true
      );
    }
    const turnDelta =
      userTurns > 0 && existingRecord.lastShownTurn > 0
        ? userTurns - existingRecord.lastShownTurn
        : -1;
    const seqDelta = bucket.callSeq - existingRecord.lastShownSeq;
    // Use monotonic turnDelta when valid (>= 0); fall back to monotonic callSeq when context missing or truncated
    const inCooldown =
      turnDelta >= 0 ? turnDelta <= COOLDOWN_TURNS : seqDelta <= COOLDOWN_TURNS;
    if (inCooldown) {
      return makeSuppressed(
        "cooldown",
        true,
        rawEligibleLoop,
        rawEligibleSwarm,
        goalFingerprint,
        true
      );
    }
  }

  // Always synthesize through the unified trusted template (guarantees 3-field seed, protected local-only boundary,
  // zero competing cards, zero +N more overflow, and valid HMAC dismissToken).
  const suggestion = synthesizeSuggestion({
    kind,
    remaining,
    parallel:
      parallel !== "unknown"
        ? parallel
        : rawEligibleSwarm
          ? "multi_wave"
          : "none",
    goalSeed: effectiveGoalSeed,
    actions: tacticalActions.length > 0 ? tacticalActions : actions,
    protectedRepo,
    isZh,
    sessionHash,
    goalFingerprint,
    secret,
  });

  bucket.goals[goalFingerprint] = {
    lastShownTurn: userTurns,
    lastShownSeq: bucket.callSeq,
    shownCount: isSameTurnRetry
      ? existingRecord!.shownCount
      : (existingRecord?.shownCount ?? 0) + 1,
    dismissed: false,
    updatedAt: nowMs,
  };

  return {
    evaluation: {
      hasTaskState,
      remaining,
      parallel,
      rawEligibleLoop,
      rawEligibleSwarm,
      decision: hasModelOrch && !hasTaskState ? "model_extracted" : kind,
      suppressedReason: null,
      goalFingerprint,
      suggestion,
      filteredActions: safeFilteredActions,
    },
    ledgerDirty: true,
  };
}

/**
 * Transactional wrapper around evaluateOrchestrationPolicy using cross-process NTFS lockfile.
 */
export function evaluateOrchestrationWithPersistence(params: {
  dataDir: string | null;
  mode: "pills" | "approval";
  taskState?: TaskStateInput;
  actions: NormalizedActionLike[];
  sessionContext: SessionContextSnapshot | null;
  isZh: boolean;
  killSwitch?: boolean;
  nowMs?: number;
  secret?: Buffer;
}): { evaluation: RoutingEvaluation; persisted: boolean } {
  const { dataDir, ...rest } = params;
  if (!dataDir) {
    const { evaluation, ledgerDirty } = evaluateOrchestrationPolicy({
      ...rest,
      ledger: MEMORY_LEDGER,
    });
    if (ledgerDirty) {
      MEMORY_LEDGER.sessions = pruneLedger(MEMORY_LEDGER).sessions;
    }
    return { evaluation, persisted: true };
  }
  const filePath = path.join(dataDir, "orchestration-ledger.json");
  let captured: RoutingEvaluation | null = null;
  const tx = atomicModifyJsonFile(
    filePath,
    MAX_FILE_BYTES,
    parseLedger,
    (ledger) => {
      const { evaluation, ledgerDirty } = evaluateOrchestrationPolicy({
        ...rest,
        ledger,
      });
      captured = evaluation;
      return {
        next: ledgerDirty ? pruneLedger(ledger) : ledger,
        shouldWrite: ledgerDirty,
      };
    }
  );
  if (captured) {
    return { evaluation: captured, persisted: tx.ok };
  }
  const fallback = evaluateOrchestrationPolicy({
    ...rest,
    ledger: createEmptyLedger(),
  });
  return { evaluation: fallback.evaluation, persisted: false };
}
