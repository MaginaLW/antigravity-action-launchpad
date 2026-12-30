import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  computeCallCorrelationKey,
  createEmptyLedger,
  dismissGoalInLedger,
  evaluateOrchestrationPolicy,
  evaluateOrchestrationWithPersistence,
  isExplicitOrchestrationAction,
  loadLedger,
  loadSessionContext,
} from "../src/routing-policy.ts";
import { atomicModifyJsonFile } from "../src/fs-safe.ts";
import { recordTelemetry, resolvePluginDataDir } from "../src/telemetry.ts";
import { evaluatePreToolContext } from "./pre-tool-context-hook.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const PRE_TOOL_HOOK = path.join(__dirname, "pre-tool-context-hook.mjs");

const tmpDirs = [];
function mkTmp(prefix = "al-policy-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

after(() => {
  for (const d of tmpDirs) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  }
});

const sampleActions = [
  { id: "a1", label: "跑核心单测", prompt: "运行核心单测", tone: "primary" },
  { id: "a2", label: "检查 diff", prompt: "检查 git diff", tone: "neutral" },
];

describe("routing-policy & hardened security/state invariants", () => {
  it("1. suppresses done, trivial, blocked, unknown, missing taskState, approval, and kill switch", () => {
    for (const remaining of ["done", "trivial", "blocked", "unknown"]) {
      const { evaluation } = evaluateOrchestrationPolicy({
        mode: "pills",
        taskState: { remaining, parallel: "multi_wave", goalSeed: "Should suppress" },
        actions: sampleActions,
        sessionContext: {
          sessionHash: "s1",
          userTurns: 10,
          activeLoop: false,
          activeSwarm: false,
          protectedRepo: false,
          ts: Date.now(),
        },
        ledger: createEmptyLedger(),
        isZh: true,
      });
      assert.equal(evaluation.decision, "none");
      assert.equal(evaluation.suggestion, null);
      assert.equal(evaluation.suppressedReason, remaining);
    }

    const missing = evaluateOrchestrationPolicy({
      mode: "pills",
      actions: sampleActions,
      sessionContext: {
        sessionHash: "s1",
        userTurns: 15,
        activeLoop: false,
        activeSwarm: false,
        protectedRepo: false,
        ts: Date.now(),
      },
      ledger: createEmptyLedger(),
      isZh: true,
    });
    assert.equal(missing.evaluation.decision, "none");
    assert.equal(missing.evaluation.suppressedReason, "unknown");

    const approval = evaluateOrchestrationPolicy({
      mode: "approval",
      taskState: { remaining: "multi_step", parallel: "multi_wave" },
      actions: sampleActions,
      sessionContext: null,
      ledger: createEmptyLedger(),
      isZh: true,
    });
    assert.equal(approval.evaluation.suppressedReason, "approval_mode");

    const killed = evaluateOrchestrationPolicy({
      mode: "pills",
      taskState: { remaining: "multi_step", parallel: "multi_wave" },
      actions: sampleActions,
      sessionContext: null,
      ledger: createEmptyLedger(),
      isZh: true,
      killSwitch: true,
    });
    assert.equal(killed.evaluation.suppressedReason, "kill_switch");
  });

  it("2. routes loop, T1 parallel (no /swarm copy), T2 swarm, and combined cleanly", () => {
    const loopOnly = evaluateOrchestrationPolicy({
      mode: "pills",
      taskState: { remaining: "multi_step", parallel: "none", goalSeed: "完成 Phase 2 与 Phase 3" },
      actions: sampleActions,
      sessionContext: {
        sessionHash: "s2",
        userTurns: 4,
        activeLoop: false,
        activeSwarm: false,
        protectedRepo: false,
        ts: Date.now(),
      },
      ledger: createEmptyLedger(),
      isZh: true,
    });
    assert.equal(loopOnly.evaluation.decision, "loop");
    assert.equal(loopOnly.evaluation.suggestion?.skill, "autonomous-loop");
    assert.equal(loopOnly.evaluation.suggestion?.copyCommand, undefined);
    assert.ok(loopOnly.evaluation.suggestion?.dismissToken);
    assert.ok(loopOnly.evaluation.suggestion?.prompt.includes("目标终点："));
    assert.ok(loopOnly.evaluation.suggestion?.prompt.includes("建议拓扑："));
    assert.ok(loopOnly.evaluation.suggestion?.prompt.includes("保守边界："));

    // M2: T1_parallel must NOT expose raw /swarm copyCommand
    const t1Parallel = evaluateOrchestrationPolicy({
      mode: "pills",
      taskState: { remaining: "single", parallel: "independent", goalSeed: "两路独立代码审计" },
      actions: sampleActions,
      sessionContext: {
        sessionHash: "s2",
        userTurns: 1,
        activeLoop: false,
        activeSwarm: false,
        protectedRepo: false,
        ts: Date.now(),
      },
      ledger: createEmptyLedger(),
      isZh: true,
    });
    assert.equal(t1Parallel.evaluation.decision, "swarm");
    assert.equal(t1Parallel.evaluation.suggestion?.topology, "T1_parallel");
    assert.equal(t1Parallel.evaluation.suggestion?.copyCommand, undefined);

    const swarmT2 = evaluateOrchestrationPolicy({
      mode: "pills",
      taskState: { remaining: "single", parallel: "multi_wave", goalSeed: "前后端联动改造" },
      actions: sampleActions,
      sessionContext: {
        sessionHash: "s2",
        userTurns: 1,
        activeLoop: false,
        activeSwarm: false,
        protectedRepo: false,
        ts: Date.now(),
      },
      ledger: createEmptyLedger(),
      isZh: true,
    });
    assert.equal(swarmT2.evaluation.decision, "swarm");
    assert.equal(swarmT2.evaluation.suggestion?.topology, "T2_swarm");
    assert.equal(swarmT2.evaluation.suggestion?.copyCommand, "/swarm");

    const combined = evaluateOrchestrationPolicy({
      mode: "pills",
      taskState: { remaining: "multi_step", parallel: "multi_wave", goalSeed: "双仓重构与验证" },
      actions: sampleActions,
      sessionContext: {
        sessionHash: "s2",
        userTurns: 5,
        activeLoop: false,
        activeSwarm: false,
        protectedRepo: false,
        ts: Date.now(),
      },
      ledger: createEmptyLedger(),
      isZh: true,
    });
    assert.equal(combined.evaluation.decision, "combined_loop_swarm");
    assert.equal(combined.evaluation.suggestion?.topology, "T2_swarm");
    assert.equal(combined.evaluation.suggestion?.copyCommand, "/swarm");
  });

  it("3. enforces protected repo local-only boundary on loop AND swarm, suppressing raw /swarm copy", () => {
    for (const par of ["none", "multi_wave"]) {
      const res = evaluateOrchestrationPolicy({
        mode: "pills",
        taskState: { remaining: par === "none" ? "multi_step" : "single", parallel: par, goalSeed: "本地仿真脚本重构" },
        actions: sampleActions,
        sessionContext: {
          sessionHash: "s_prot",
          userTurns: 1,
          activeLoop: false,
          activeSwarm: false,
          protectedRepo: true,
          ts: Date.now(),
        },
        ledger: createEmptyLedger(),
        isZh: true,
      });
      assert.ok(res.evaluation.suggestion);
      assert.equal(res.evaluation.suggestion.protectedLocalOnly, true);
      assert.equal(res.evaluation.suggestion.copyCommand, undefined);
      assert.ok(res.evaluation.suggestion.prompt.includes("await_owner_ship"));
      assert.ok(res.evaluation.suggestion.disclosure.includes("受保护仓仅本地推进"));
    }
  });

  it("4. REPRO1: blocks prototype pollution, forged dismissToken, and phantom dismissal entries", () => {
    const dataDir = mkTmp("al-repro1-");
    const origToString = Object.prototype.toString;

    // Prototype pollution attempts rejected
    for (const bad of ["toString", "__proto__", "constructor", "prototype", "../escape", "a b"]) {
      const r = dismissGoalInLedger(dataDir, bad, "fp1", { requireToken: false, requireExistingEntry: false });
      assert.equal(r.ok, false);
      assert.equal(r.reason, "invalid_identifier");
    }
    assert.equal(Object.prototype.toString, origToString);
    assert.equal("fp1" in Object.prototype.toString, false);

    // Create legitimate suggestion via persistence wrapper
    const first = evaluateOrchestrationWithPersistence({
      dataDir,
      mode: "pills",
      taskState: { remaining: "multi_step", parallel: "none", goalSeed: "Phase A" },
      actions: sampleActions,
      sessionContext: {
        sessionHash: "sess_safe_1",
        userTurns: 4,
        activeLoop: false,
        activeSwarm: false,
        protectedRepo: false,
        ts: Date.now(),
      },
      isZh: true,
    });
    assert.ok(first.evaluation.suggestion);
    const { sessionHash, goalFingerprint, dismissToken } = first.evaluation.suggestion;

    // Forged token rejected
    const badTok = dismissGoalInLedger(dataDir, sessionHash, goalFingerprint, {
      dismissToken: "deadbeefdeadbeefdeadbeef",
    });
    assert.equal(badTok.ok, false);
    assert.equal(badTok.reason, "invalid_token");

    // Unknown goal rejected even with valid token format
    const unknown = dismissGoalInLedger(dataDir, "other_sess", "v2_loop_abc123", {
      requireToken: false,
      requireExistingEntry: true,
    });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.reason, "unknown_goal");

    // Valid token succeeds & suppresses subsequent calls
    const ok = dismissGoalInLedger(dataDir, sessionHash, goalFingerprint, { dismissToken });
    assert.equal(ok.ok, true);
    const afterDismiss = evaluateOrchestrationWithPersistence({
      dataDir,
      mode: "pills",
      taskState: { remaining: "multi_step", parallel: "none", goalSeed: "Phase A" },
      actions: sampleActions,
      sessionContext: {
        sessionHash: "sess_safe_1",
        userTurns: 20,
        activeLoop: false,
        activeSwarm: false,
        protectedRepo: false,
        ts: Date.now(),
      },
      isZh: true,
    });
    assert.equal(afterDismiss.evaluation.decision, "none");
    assert.equal(afterDismiss.evaluation.suppressedReason, "dismissed");
  });

  it("5. H3 & M9: strips model-authored loop/t2_swarm under hard gates and avoids substring false positives", () => {
    // Substring mention in tactical test action must NOT be classified as orchestration
    assert.equal(
      isExplicitOrchestrationAction({
        id: "t1",
        label: "跑 autonomous-loop 单测",
        prompt: "运行 tests/autonomous_loop_test.py 单测",
      }),
      false
    );
    assert.equal(
      isExplicitOrchestrationAction({
        id: "o1",
        label: "启动循环",
        skill: "autonomous-loop",
        prompt: "启用 autonomous-loop",
      }),
      true
    );

    const actionsWithModelLoop = [
      ...sampleActions,
      { id: "m_loop", label: "继续自动迭代", skill: "autonomous-loop", prompt: "启用 autonomous-loop 推进", tone: "neutral" },
      { id: "m_t2", label: "Swarm 协作", prompt: "按 T2_swarm 推进", tone: "neutral" },
    ];

    // Under killSwitch, active_swarm, or dismissed -> model-authored orchestration MUST be stripped
    for (const opts of [
      { killSwitch: true, activeSwarm: false },
      { killSwitch: false, activeSwarm: true },
    ]) {
      const res = evaluateOrchestrationPolicy({
        mode: "pills",
        taskState: { remaining: "multi_step", parallel: "multi_wave", goalSeed: "Big task" },
        actions: actionsWithModelLoop,
        sessionContext: {
          sessionHash: "s_h3",
          userTurns: 5,
          activeLoop: false,
          activeSwarm: opts.activeSwarm,
          protectedRepo: false,
          ts: Date.now(),
        },
        ledger: createEmptyLedger(),
        isZh: true,
        killSwitch: opts.killSwitch,
      });
      assert.equal(res.evaluation.suggestion, null);
      assert.equal(res.evaluation.filteredActions.length, 2);
      assert.ok(res.evaluation.filteredActions.every((a) => !isExplicitOrchestrationAction(a)));
    }

    // When permitted, model-authored loop is extracted into unified strip (not duplicated in tactical rows)
    const allowed = evaluateOrchestrationPolicy({
      mode: "pills",
      taskState: { remaining: "multi_step", parallel: "none", goalSeed: "Big task" },
      actions: actionsWithModelLoop,
      sessionContext: {
        sessionHash: "s_h3_ok",
        userTurns: 5,
        activeLoop: false,
        activeSwarm: false,
        protectedRepo: true,
        ts: Date.now(),
      },
      ledger: createEmptyLedger(),
      isZh: true,
    });
    assert.equal(allowed.evaluation.filteredActions.length, 2);
    assert.ok(allowed.evaluation.suggestion);
    assert.equal(allowed.evaluation.suggestion.protectedLocalOnly, true);
    assert.ok(allowed.evaluation.suggestion.prompt.includes("await_owner_ship"));
  });

  it("6. REPRO5a/5b & M4: enforces cooldown with null context, negative turn delta, same-turn retry dedup, and phase reset", () => {
    // 5a: sessionContext === null still enforces 3-call cooldown via monotonic callSeq
    const ledgerNull = createEmptyLedger();
    const n1 = evaluateOrchestrationPolicy({
      mode: "pills",
      taskState: { remaining: "multi_step", parallel: "none", goalSeed: "Null ctx task" },
      actions: sampleActions,
      sessionContext: null,
      ledger: ledgerNull,
      isZh: true,
    });
    assert.equal(n1.evaluation.decision, "loop");
    const n2 = evaluateOrchestrationPolicy({
      mode: "pills",
      taskState: { remaining: "multi_step", parallel: "none", goalSeed: "Null ctx task" },
      actions: sampleActions,
      sessionContext: null,
      ledger: ledgerNull,
      isZh: true,
    });
    assert.equal(n2.evaluation.suppressedReason, "cooldown");

    // 5b: Negative turn delta (e.g. truncated counter reset from 10 -> 4) falls back to callSeq instead of permanent lock
    const ledgerTrunc = createEmptyLedger();
    const mkCtx = (turn) => ({
      sessionHash: "s_trunc",
      userTurns: turn,
      activeLoop: false,
      activeSwarm: false,
      protectedRepo: false,
      ts: Date.now(),
    });
    const t10 = evaluateOrchestrationPolicy({
      mode: "pills",
      taskState: { remaining: "multi_step", parallel: "none", goalSeed: "Long task" },
      actions: sampleActions,
      sessionContext: mkCtx(10),
      ledger: ledgerTrunc,
      isZh: true,
    });
    assert.equal(t10.evaluation.decision, "loop");

    // M4: Same-turn retry (turn=10 again) re-renders without burning shownCount to 2
    const t10Retry = evaluateOrchestrationPolicy({
      mode: "pills",
      taskState: { remaining: "multi_step", parallel: "none", goalSeed: "Long task" },
      actions: sampleActions,
      sessionContext: mkCtx(10),
      ledger: ledgerTrunc,
      isZh: true,
    });
    assert.equal(t10Retry.evaluation.decision, "loop");
    assert.equal(
      ledgerTrunc.sessions.s_trunc.goals[t10.evaluation.goalFingerprint].shownCount,
      1
    );

    // 3 subsequent calls with regressed turn=4 stay in cooldown (seqDelta 1, 2, 3)
    for (let i = 0; i < 3; i++) {
      const tc = evaluateOrchestrationPolicy({
        mode: "pills",
        taskState: { remaining: "multi_step", parallel: "none", goalSeed: "Long task" },
        actions: sampleActions,
        sessionContext: mkCtx(4),
        ledger: ledgerTrunc,
        isZh: true,
      });
      assert.equal(tc.evaluation.suppressedReason, "cooldown");
    }
    // 4th call (seqDelta === 4 > 3) unblocks cleanly!
    const tUnblocked = evaluateOrchestrationPolicy({
      mode: "pills",
      taskState: { remaining: "multi_step", parallel: "none", goalSeed: "Long task" },
      actions: sampleActions,
      sessionContext: mkCtx(4),
      ledger: ledgerTrunc,
      isZh: true,
    });
    assert.equal(tUnblocked.evaluation.decision, "loop");
  });

  it("7. REPRO2 & REPRO3a/b/c: authoritative members.json/loop-state.json & quoted Windows paths", () => {
    const dataDir = mkTmp("al-repro23-data-");
    const brainRoot = mkTmp("al-repro23-brain-");
    const artDir = path.join(brainRoot, "brain", "conv-r23");
    const logsDir = path.join(artDir, ".system_generated", "logs");
    const swarmDir = path.join(artDir, ".system_generated", "swarm");
    fs.mkdirSync(logsDir, { recursive: true });
    fs.mkdirSync(swarmDir, { recursive: true });

    // REPRO2: members.json says all workers KILLED -> must override historical swarm(add) in transcript
    fs.writeFileSync(
      path.join(swarmDir, "members.json"),
      JSON.stringify({
        members: {
          monitor: { role: "worker", killed: false, phase: "RUNNING" },
          w1: { role: "worker", killed: true, phase: "KILLED" },
        },
      }),
      "utf8"
    );

    const tp = path.join(logsDir, "transcript.jsonl");
    const writeLines = (lines) =>
      fs.writeFileSync(tp, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");

    // REPRO3a + REPRO3c: Windows quoted loop_driver.py init + unrelated GENERIC containing READY_TO_STOP
    writeLines([
      { step_index: 0, type: "USER_INPUT", source: "USER_EXPLICIT", content: "<USER_REQUEST>Turn 1</USER_REQUEST>" },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [
          { name: "swarm", args: { action: '"add"' } },
          { name: "run_command", args: { CommandLine: '"python -B \\"C:\\\\skills\\\\loop_driver.py\\" init"' } },
        ],
      },
      { step_index: 2, type: "GENERIC", content: '{"ok": true, "status": "ACTIVE"}' },
      { step_index: 3, type: "PLANNER_RESPONSE", tool_calls: [{ name: "read_file", args: { Path: '"test.py"' } }] },
      { step_index: 4, type: "GENERIC", content: "assert status == 'READY_TO_STOP' # unrelated test output" },
    ]);

    const wsDir = mkTmp("al-ws-r23-");
    evaluatePreToolContext(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-r23",
        transcriptPath: tp,
        artifactDirectoryPath: artDir,
        cwd: wsDir,
        toolCall: { name: "call_mcp_tool", args: { ToolName: '"deck_actions"' } },
      },
      { env: { PLUGIN_DATA: dataDir } }
    );
    const snap1 = loadSessionContext(dataDir, wsDir);
    assert.ok(snap1);
    assert.equal(snap1.activeSwarm, false, "Killed members.json must override historical swarm(add)");
    assert.equal(snap1.activeLoop, true, "Windows quoted loop_driver.py init must set activeLoop and ignore unrelated READY_TO_STOP");

    // REPRO3b: --status stopped / HARD_STOP clears activeLoop
    writeLines([
      { step_index: 0, type: "USER_INPUT", source: "USER_EXPLICIT", content: "<USER_REQUEST>Turn 1</USER_REQUEST>" },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "run_command", args: { CommandLine: '"python loop_driver.py init"' } }],
      },
      { step_index: 2, type: "GENERIC", content: '{"ok": true, "status": "ACTIVE"}' },
      {
        step_index: 3,
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "run_command", args: { CommandLine: '"python loop_driver.py record-iter --status stopped"' } }],
      },
      { step_index: 4, type: "GENERIC", content: '{"ok": true, "status": "STOPPED", "decision": "HARD_STOP"}' },
    ]);
    evaluatePreToolContext(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-r23",
        transcriptPath: tp,
        artifactDirectoryPath: artDir,
        cwd: wsDir,
        toolCall: { name: "call_mcp_tool", args: { ToolName: '"deck_actions"' } },
      },
      { env: { PLUGIN_DATA: dataDir } }
    );
    const snap2 = loadSessionContext(dataDir, wsDir);
    assert.equal(snap2?.activeLoop, false, "STOPPED / HARD_STOP must clear activeLoop");
  });

  it("8. REPRO4 & R2-MAJ-01: 1-to-1 callCorrelationKey isolates concurrent sessions, rejects uncorrelated fallback, and fails closed on collision", () => {
    const dataDir = mkTmp("al-repro4-data-");
    const privFile = path.join(mkTmp("al-priv-"), "privacy-denylist.md");
    const secretWs = mkTmp("al-secret-ws-");
    const publicWs = mkTmp("al-public-ws-");
    const pluginCwd = mkTmp("al-plugin-cwd-");
    fs.writeFileSync(privFile, `- [X] ${secretWs}\n`, "utf8");

    const now = Date.now();
    const secretArgs = {
      heading: "Protected Actions",
      actions: [{ id: "sec1", label: "Check solver" }],
      taskState: { remaining: "multi_step", parallel: "none", goalSeed: "Local check" },
    };
    const publicArgs = {
      heading: "Public Actions",
      actions: [{ id: "pub1", label: "Run tests" }],
      taskState: { remaining: "multi_step", parallel: "none", goalSeed: "Public refactor" },
    };
    const sharedArgs = {
      heading: "Identical Card",
      actions: [{ id: "same", label: "Continue" }],
      taskState: { remaining: "multi_step", parallel: "multi_wave", goalSeed: "Same" },
    };

    // (a) Concurrent protected + unprotected sessions resolve 1-to-1 from pluginCwd via correlationKey
    evaluatePreToolContext(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-secret",
        cwd: secretWs,
        toolCall: { name: "call_mcp_tool", args: { ToolName: '"deck_actions"', Arguments: JSON.stringify(secretArgs) } },
      },
      { env: { PLUGIN_DATA: dataDir, ACTION_LAUNCHPAD_PRIVACY_FILE: privFile }, nowMs: now }
    );
    evaluatePreToolContext(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-public",
        cwd: publicWs,
        toolCall: { name: "call_mcp_tool", args: { ToolName: '"deck_actions"', Arguments: JSON.stringify(publicArgs) } },
      },
      { env: { PLUGIN_DATA: dataDir, ACTION_LAUNCHPAD_PRIVACY_FILE: privFile }, nowMs: now + 500 }
    );

    const secretSnap = loadSessionContext(dataDir, pluginCwd, now + 800, computeCallCorrelationKey(secretArgs));
    assert.ok(secretSnap);
    assert.equal(secretSnap.protectedRepo, true);
    assert.equal(secretSnap.ambiguous ?? false, false);

    const publicSnap = loadSessionContext(dataDir, pluginCwd, now + 800, computeCallCorrelationKey(publicArgs));
    assert.ok(publicSnap);
    assert.equal(publicSnap.protectedRepo, false);
    assert.equal(publicSnap.ambiguous ?? false, false);

    // (b) Uncorrelated fresh session from pluginCwd returns null (NEVER adopts another session's snapshot)
    const unrelatedKey = computeCallCorrelationKey({ heading: "Unseen", actions: [{ id: "u", label: "Fresh" }] });
    assert.equal(loadSessionContext(dataDir, pluginCwd, now + 800, unrelatedKey), null);

    // (c) Identical concurrent call args across protected + unprotected sessions fail CLOSED
    evaluatePreToolContext(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-secret-dup",
        cwd: secretWs,
        toolCall: { name: "deck_actions", args: sharedArgs },
      },
      { env: { PLUGIN_DATA: dataDir, ACTION_LAUNCHPAD_PRIVACY_FILE: privFile }, nowMs: now + 1000 }
    );
    evaluatePreToolContext(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-public-dup",
        cwd: publicWs,
        toolCall: { name: "deck_actions", args: sharedArgs },
      },
      { env: { PLUGIN_DATA: dataDir, ACTION_LAUNCHPAD_PRIVACY_FILE: privFile }, nowMs: now + 1200 }
    );
    const conflictSnap = loadSessionContext(dataDir, pluginCwd, now + 1300, computeCallCorrelationKey(sharedArgs));
    assert.ok(conflictSnap);
    assert.equal(conflictSnap.ambiguous, true);
    assert.equal(conflictSnap.protectedRepo, true);

    const pol = evaluateOrchestrationPolicy({
      mode: "pills",
      taskState: { remaining: "multi_step", parallel: "multi_wave", goalSeed: "Anything" },
      actions: sampleActions,
      sessionContext: conflictSnap,
      ledger: createEmptyLedger(),
      isZh: true,
    });
    assert.equal(pol.evaluation.decision, "none");
    assert.equal(pol.evaluation.suppressedReason, "ambiguous_session");

    // (d) Two concurrent sessions sharing the same CWD without correlationKey fail closed via byCwd
    evaluatePreToolContext(
      { hookEventName: "PreToolUse", conversationId: "same-cwd-1", cwd: publicWs, toolCall: { name: "deck_actions" } },
      { env: { PLUGIN_DATA: dataDir, ACTION_LAUNCHPAD_PRIVACY_FILE: privFile }, nowMs: now + 2000 }
    );
    evaluatePreToolContext(
      { hookEventName: "PreToolUse", conversationId: "same-cwd-2", cwd: publicWs, toolCall: { name: "deck_actions" } },
      { env: { PLUGIN_DATA: dataDir, ACTION_LAUNCHPAD_PRIVACY_FILE: privFile }, nowMs: now + 2200 }
    );
    const sameCwdSnap = loadSessionContext(dataDir, publicWs, now + 2300, null);
    assert.equal(sameCwdSnap?.ambiguous, true);
  });

  it("9. H2: real separate-process Windows NTFS concurrent ledger writes preserve all updates without corruption", async () => {
    const dataDir = mkTmp("al-ntfs-mp-");
    const workerCode = `
      import { evaluateOrchestrationWithPersistence } from ${JSON.stringify(
        new URL("../src/routing-policy.ts", import.meta.url).href
      )};
      const idx = process.argv[2];
      const dataDir = process.argv[3];
      for (let i = 0; i < 4; i++) {
        evaluateOrchestrationWithPersistence({
          dataDir,
          mode: "pills",
          taskState: { remaining: "multi_step", parallel: "none", goalSeed: "Goal-" + idx + "-" + i },
          actions: [{ id: "a1", label: "Next", prompt: "Next", tone: "primary" }],
          sessionContext: {
            sessionHash: "mp_sess_" + idx,
            userTurns: i + 3,
            activeLoop: false,
            activeSwarm: false,
            protectedRepo: false,
            ts: Date.now(),
          },
          isZh: false,
        });
      }
    `;
    const workerPath = path.join(dataDir, "mp-worker.mjs");
    fs.writeFileSync(workerPath, workerCode, "utf8");

    const procs = [0, 1, 2, 3].map(
      (idx) =>
        new Promise((resolve, reject) => {
          const child = spawn(process.execPath, [workerPath, String(idx), dataDir], {
            windowsHide: true,
            stdio: "pipe",
          });
          let stderr = "";
          child.stderr.on("data", (d) => (stderr += d));
          child.on("close", (code) => {
            if (code === 0) resolve();
            else reject(new Error(`Worker ${idx} exited ${code}: ${stderr}`));
          });
        })
    );
    await Promise.all(procs);

    const finalLedger = loadLedger(dataDir);
    for (let idx = 0; idx < 4; idx++) {
      const bucket = finalLedger.sessions[`mp_sess_${idx}`];
      assert.ok(bucket, `Missing session mp_sess_${idx} after concurrent writes`);
      assert.equal(Object.keys(bucket.goals).length, 4, `Lost goal update in mp_sess_${idx}`);
    }
    const leftovers = fs
      .readdirSync(dataDir)
      .filter((f) => f.endsWith(".lock") || f.endsWith(".tmp"));
    assert.deepEqual(leftovers, [], `Unexpected lock/tmp leftovers: ${leftovers.join(", ")}`);
  });

  it("10. M1/M6: monotonic cursor past 260KB transcript, strict resolvePluginDataDir (no /tmp fallback), and telemetry p95", () => {
    assert.equal(resolvePluginDataDir({}), null);
    assert.equal(resolvePluginDataDir({ PLUGIN_DATA: "${PLUGIN_DATA}" }), null);

    const dataDir = mkTmp("al-cursor-data-");
    const wsDir = mkTmp("al-cursor-ws-");
    const tp = path.join(wsDir, "transcript.jsonl");
    const pad = "x".repeat(4096);
    const lines = [];
    for (let t = 1; t <= 6; t++) {
      lines.push({ step_index: t * 2 - 2, type: "USER_INPUT", source: "USER_EXPLICIT", content: `<USER_REQUEST>Turn ${t}</USER_REQUEST>` });
      lines.push({ step_index: t * 2 - 1, type: "GENERIC", content: pad });
    }
    fs.writeFileSync(tp, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");
    evaluatePreToolContext(
      { hookEventName: "PreToolUse", conversationId: "conv-cursor", transcriptPath: tp, cwd: wsDir, toolCall: { name: "deck_actions" } },
      { env: { PLUGIN_DATA: dataDir } }
    );
    assert.equal(loadSessionContext(dataDir, wsDir)?.userTurns, 6);

    // Append > 260KB of tool output + 1 more user turn -> cursor stays monotonic at 7 (never drops!)
    const bigAppend = [];
    for (let i = 0; i < 70; i++) {
      bigAppend.push(JSON.stringify({ step_index: 20 + i, type: "GENERIC", content: pad }));
    }
    bigAppend.push(JSON.stringify({ step_index: 95, type: "USER_INPUT", source: "USER_EXPLICIT", content: "<USER_REQUEST>Turn 7</USER_REQUEST>" }));
    fs.appendFileSync(tp, bigAppend.join("\n") + "\n", "utf8");
    assert.ok(fs.statSync(tp).size > 260 * 1024);

    evaluatePreToolContext(
      { hookEventName: "PreToolUse", conversationId: "conv-cursor", transcriptPath: tp, cwd: wsDir, toolCall: { name: "deck_actions" } },
      { env: { PLUGIN_DATA: dataDir } }
    );
    assert.equal(loadSessionContext(dataDir, wsDir)?.userTurns, 7);

    // Telemetry sanitized & returnedOrchestration field
    assert.equal(
      recordTelemetry(
        {
          event: "deck_call",
          sessionHash: "abc123",
          mode: "pills",
          returnedOrchestration: true,
          latencyMs: 0.4,
        },
        { env: { PLUGIN_DATA: dataDir } }
      ),
      true
    );
    const parsedTel = JSON.parse(
      fs.readFileSync(path.join(dataDir, "telemetry.jsonl"), "utf8").trim()
    );
    assert.equal(parsedTel.returnedOrchestration, true);

    // Pure policy p95 << 25ms
    const samples = [];
    for (let i = 0; i < 500; i++) {
      const t0 = performance.now();
      evaluateOrchestrationPolicy({
        mode: "pills",
        taskState: { remaining: "multi_step", parallel: "multi_wave", goalSeed: `Phase ${i}` },
        actions: sampleActions,
        sessionContext: { sessionHash: `s_${i % 10}`, userTurns: (i % 12) + 1, activeLoop: false, activeSwarm: false, protectedRepo: false, ts: Date.now() },
        ledger: createEmptyLedger(),
        isZh: true,
      });
      samples.push(performance.now() - t0);
    }
    samples.sort((a, b) => a - b);
    assert.ok(samples[Math.floor(samples.length * 0.95)] < 25);

    // CLI hook exits 0 with {}
    const cli = spawnSync(process.execPath, [PRE_TOOL_HOOK], {
      cwd: ROOT,
      input: JSON.stringify({ hookEventName: "PreToolUse", toolCall: { name: "run_command" } }),
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(cli.status, 0);
    assert.deepEqual(JSON.parse(cli.stdout), {});
  });

  it("11. R2-BUG1/BUG2/BUG3: checkbox privacy parser, exact single-line turn increment, and schema-v3 repo_root loop detection", () => {
    // R2-BUG1: real `- [X] <path>` vs `- [ ] <path>` checkbox format (without backticks)
    const dataDir = mkTmp("al-r2-b123-data-");
    const privFile = path.join(mkTmp("al-r2-priv-"), "privacy-denylist.md");
    const checkedWs = mkTmp("al-checked-priv-");
    const uncheckedWs = mkTmp("al-unchecked-pub-");
    fs.writeFileSync(
      privFile,
      `# Privacy\n- [X] ${checkedWs}\n- [ ] ${uncheckedWs}\n`,
      "utf8"
    );

    const now = Date.now();
    evaluatePreToolContext(
      { hookEventName: "PreToolUse", conversationId: "b1-checked", cwd: checkedWs, toolCall: { name: "deck_actions" } },
      { env: { PLUGIN_DATA: dataDir, ACTION_LAUNCHPAD_PRIVACY_FILE: privFile }, nowMs: now }
    );
    evaluatePreToolContext(
      { hookEventName: "PreToolUse", conversationId: "b1-unchecked", cwd: uncheckedWs, toolCall: { name: "deck_actions" } },
      { env: { PLUGIN_DATA: dataDir, ACTION_LAUNCHPAD_PRIVACY_FILE: privFile }, nowMs: now }
    );
    assert.equal(loadSessionContext(dataDir, checkedWs, now)?.protectedRepo, true);
    assert.equal(loadSessionContext(dataDir, uncheckedWs, now)?.protectedRepo, false);

    // Optional env denylist (no hardcoded private repo names or personal paths in plugin source)
    const envDeniedWs = mkTmp("al-env-denied-");
    evaluatePreToolContext(
      { hookEventName: "PreToolUse", conversationId: "b1-env", cwd: envDeniedWs, toolCall: { name: "deck_actions" } },
      { env: { PLUGIN_DATA: dataDir, ACTION_LAUNCHPAD_PROTECTED_REPOS: path.basename(envDeniedWs) }, nowMs: now }
    );
    assert.equal(loadSessionContext(dataDir, envDeniedWs, now)?.protectedRepo, true);

    // Without ACTION_LAUNCHPAD_PRIVACY_FILE / ACTION_LAUNCHPAD_PROTECTED_REPOS, ordinary repos are not flagged
    const plainWs = mkTmp("al-plain-ws-");
    evaluatePreToolContext(
      { hookEventName: "PreToolUse", conversationId: "b1-plain", cwd: plainWs, toolCall: { name: "deck_actions" } },
      { env: { PLUGIN_DATA: dataDir, LOCALAPPDATA: mkTmp("al-fake-localappdata-") }, nowMs: now }
    );
    assert.equal(loadSessionContext(dataDir, plainWs, now)?.protectedRepo, false);

    // R2-BUG2: sequential Turn 1 -> Turn 2 -> Turn 3 single-line appends MUST increment 1, 2, 3 (never drop first line after offset!)
    const turnWs = mkTmp("al-r2-turns-");
    const tp = path.join(turnWs, "transcript.jsonl");
    const appendTurn = (n) =>
      fs.appendFileSync(
        tp,
        JSON.stringify({
          step_index: n,
          type: "USER_INPUT",
          source: "USER_EXPLICIT",
          content: `<USER_REQUEST>Turn ${n}</USER_REQUEST>`,
        }) + "\n",
        "utf8"
      );

    const ledger = createEmptyLedger();
    for (let t = 1; t <= 3; t++) {
      appendTurn(t);
      evaluatePreToolContext(
        { hookEventName: "PreToolUse", conversationId: "conv-b2", transcriptPath: tp, cwd: turnWs, toolCall: { name: "deck_actions" } },
        { env: { PLUGIN_DATA: dataDir }, nowMs: now + t * 100 }
      );
      const snap = loadSessionContext(dataDir, turnWs, now + t * 100);
      assert.equal(snap?.userTurns, t, `Expected exact userTurns=${t} after sequential append`);
      if (t === 1) {
        const p1 = evaluateOrchestrationPolicy({
          mode: "pills",
          taskState: { remaining: "multi_step", parallel: "none", goalSeed: "Incremental task" },
          actions: sampleActions,
          sessionContext: snap,
          ledger,
          isZh: true,
        });
        assert.equal(p1.evaluation.decision, "loop");
      } else if (t === 2) {
        const p2 = evaluateOrchestrationPolicy({
          mode: "pills",
          taskState: { remaining: "multi_step", parallel: "none", goalSeed: "Incremental task" },
          actions: sampleActions,
          sessionContext: snap,
          ledger,
          isZh: true,
        });
        assert.equal(p2.evaluation.suppressedReason, "cooldown", "Turn 2 MUST trigger cooldown, not same-turn retry");
      }
    }

    // R2-BUG3: real schema-v3 loop-state.json (repo_root, NO conversation_id) sets activeLoop=true; expired clears it
    const agyRoot = mkTmp("al-r2-agy-");
    const artDir = path.join(agyRoot, "brain", "conv-b3");
    const campDir = path.join(agyRoot, "loop_campaigns", "my-repo", "camp-1");
    fs.mkdirSync(artDir, { recursive: true });
    fs.mkdirSync(campDir, { recursive: true });
    const repoWs = mkTmp("al-r2-repo-");
    const stateFile = path.join(campDir, "loop-state.json");
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        schema_version: 3,
        repo_root: repoWs,
        status: "ACTIVE",
        budgets: { expires_at_utc: new Date(now + 3600_000).toISOString() },
        last_heartbeat_utc: new Date(now - 60_000).toISOString(),
      }),
      "utf8"
    );
    evaluatePreToolContext(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-b3",
        artifactDirectoryPath: artDir,
        cwd: repoWs,
        toolCall: { name: "deck_actions" },
      },
      { env: { PLUGIN_DATA: dataDir }, nowMs: now }
    );
    assert.equal(loadSessionContext(dataDir, repoWs, now)?.activeLoop, true);

    // Expired schema-v3 campaign no longer suppresses
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        schema_version: 3,
        repo_root: repoWs,
        status: "ACTIVE",
        budgets: { expires_at_utc: new Date(now - 60_000).toISOString() },
        last_heartbeat_utc: new Date(now - 120_000).toISOString(),
      }),
      "utf8"
    );
    evaluatePreToolContext(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-b3",
        artifactDirectoryPath: artDir,
        cwd: repoWs,
        toolCall: { name: "deck_actions" },
      },
      { env: { PLUGIN_DATA: dataDir }, nowMs: now + 500 }
    );
    assert.equal(loadSessionContext(dataDir, repoWs, now + 500)?.activeLoop, false);
  });

  it("12. R2-BUG4/BUG5/BUG7 & R2-MAJ-02: badge routing, safe single-action strip, null-dataDir dismiss, and PID-safe lockfile", () => {
    // R2-BUG4: badge-only T2_swarm action without taskState routes through unified template
    const badgeOnly = evaluateOrchestrationPolicy({
      mode: "pills",
      actions: [
        ...sampleActions,
        { id: "m_badge", label: "多代理协作", badge: "Swarm · T2_swarm", prompt: "并行协作完成重构" },
      ],
      sessionContext: {
        sessionHash: "s_b4",
        userTurns: 2,
        activeLoop: false,
        activeSwarm: false,
        protectedRepo: false,
        ts: Date.now(),
      },
      ledger: createEmptyLedger(),
      isZh: true,
    });
    assert.equal(badgeOnly.evaluation.decision, "model_extracted");
    assert.equal(badgeOnly.evaluation.suggestion?.topology, "T2_swarm");
    assert.equal(badgeOnly.evaluation.filteredActions.length, 2);

    // R2-BUG5: single-action orchestration under hard suppression MUST be stripped and replaced with al-safe-status
    const singleSuppressed = evaluateOrchestrationPolicy({
      mode: "pills",
      taskState: { remaining: "multi_step", parallel: "none", goalSeed: "Already running" },
      actions: [
        { id: "only_loop", label: "启动自动迭代", skill: "autonomous-loop", prompt: "启用 autonomous-loop" },
      ],
      sessionContext: {
        sessionHash: "s_b5",
        userTurns: 5,
        activeLoop: true,
        activeSwarm: false,
        protectedRepo: false,
        ts: Date.now(),
      },
      ledger: createEmptyLedger(),
      isZh: true,
    });
    assert.equal(singleSuppressed.evaluation.suppressedReason, "active_loop");
    assert.equal(singleSuppressed.evaluation.filteredActions.length, 1);
    assert.equal(singleSuppressed.evaluation.filteredActions[0].id, "al-safe-status");
    assert.equal(isExplicitOrchestrationAction(singleSuppressed.evaluation.filteredActions[0]), false);

    // R2-BUG7: dataDir === null uses process-local MEMORY_LEDGER so UI dismiss succeeds & persists
    const memFirst = evaluateOrchestrationWithPersistence({
      dataDir: null,
      mode: "pills",
      taskState: { remaining: "multi_step", parallel: "none", goalSeed: "InMemoryDismissUnique991" },
      actions: sampleActions,
      sessionContext: {
        sessionHash: "s_mem_991",
        userTurns: 4,
        activeLoop: false,
        activeSwarm: false,
        protectedRepo: false,
        ts: Date.now(),
      },
      isZh: true,
    });
    assert.ok(memFirst.evaluation.suggestion);
    const { sessionHash, goalFingerprint, dismissToken } = memFirst.evaluation.suggestion;
    const memDismiss = dismissGoalInLedger(null, sessionHash, goalFingerprint, { dismissToken });
    assert.equal(memDismiss.ok, true, `Expected null-dataDir dismiss to succeed, got ${JSON.stringify(memDismiss)}`);
    const memSecond = evaluateOrchestrationWithPersistence({
      dataDir: null,
      mode: "pills",
      taskState: { remaining: "multi_step", parallel: "none", goalSeed: "InMemoryDismissUnique991" },
      actions: sampleActions,
      sessionContext: {
        sessionHash: "s_mem_991",
        userTurns: 9,
        activeLoop: false,
        activeSwarm: false,
        protectedRepo: false,
        ts: Date.now(),
      },
      isZh: true,
    });
    assert.equal(memSecond.evaluation.suppressedReason, "dismissed");

    // R2-MAJ-02: live-PID stale lockfile is NEVER reclaimed; dead-PID stale lockfile IS recovered
    const lockDir = mkTmp("al-r2-lock-");
    const targetJson = path.join(lockDir, "state.json");
    const lockFile = `${targetJson}.lock`;
    fs.writeFileSync(targetJson, JSON.stringify({ v: 1 }), "utf8");
    const liveLockContent = `${process.pid}:live-owner-tok:${Date.now() - 20_000}`;
    fs.writeFileSync(lockFile, liveLockContent, "utf8");
    const oldTime = new Date(Date.now() - 20_000);
    fs.utimesSync(lockFile, oldTime, oldTime);

    const blockedRes = atomicModifyJsonFile(
      targetJson,
      65536,
      (raw) => (raw ? JSON.parse(raw) : { v: 0 }),
      (cur) => ({ next: { v: cur.v + 1 }, shouldWrite: true }),
      { staleMs: 100, maxAttempts: 3 }
    );
    assert.equal(blockedRes.ok, false, "Live-PID stale lock MUST NOT be reclaimed");
    assert.equal(fs.readFileSync(lockFile, "utf8"), liveLockContent, "Live lockfile must remain untouched");
    assert.deepEqual(JSON.parse(fs.readFileSync(targetJson, "utf8")), { v: 1 });

    // Now replace lock with a dead PID -> must recover cleanly
    fs.writeFileSync(lockFile, `99999999:dead-owner-tok:${Date.now() - 20_000}`, "utf8");
    fs.utimesSync(lockFile, oldTime, oldTime);
    const recoveredRes = atomicModifyJsonFile(
      targetJson,
      65536,
      (raw) => (raw ? JSON.parse(raw) : { v: 0 }),
      (cur) => ({ next: { v: cur.v + 1 }, shouldWrite: true }),
      { staleMs: 100, maxAttempts: 5 }
    );
    assert.equal(recoveredRes.ok, true, "Dead-PID stale lock should be reclaimed cleanly");
    assert.deepEqual(JSON.parse(fs.readFileSync(targetJson, "utf8")), { v: 2 });
    assert.equal(fs.existsSync(lockFile), false, "Lockfile should be cleaned up after commit");
  });
});
