import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CLARIFY_OR_DECK_RECOVERY_REASON,
  DECK_RECOVERY_REASON,
  evaluateStop,
} from "./stop-hook.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const HOOK_SCRIPT = path.join(__dirname, "stop-hook.mjs");

const tmpDirs = [];

function makeTempWorkspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "al-stop-test-"));
  tmpDirs.push(dir);
  return dir;
}

function writeTranscript(dir, lines) {
  const logDir = path.join(dir, ".system_generated", "logs");
  fs.mkdirSync(logDir, { recursive: true });
  const filePath = path.join(logDir, "transcript.jsonl");
  fs.writeFileSync(
    filePath,
    lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") +
      "\n",
    "utf8"
  );
  return filePath;
}

function writeSwarmMembers(dir, members) {
  const swarmDir = path.join(dir, ".system_generated", "swarm");
  fs.mkdirSync(swarmDir, { recursive: true });
  fs.writeFileSync(
    path.join(swarmDir, "members.json"),
    JSON.stringify({ title: "test swarm", members }),
    "utf8"
  );
}

function userInput(
  step_index,
  text = "<USER_REQUEST>\nRefactor module\n</USER_REQUEST>"
) {
  return {
    step_index,
    source: "USER_EXPLICIT",
    type: "USER_INPUT",
    status: "DONE",
    content: text,
  };
}

function planOffSystem(step_index) {
  return {
    step_index,
    source: "SYSTEM",
    type: "SYSTEM_MESSAGE",
    status: "DONE",
    content:
      "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\nPlan mode is off: this turn runs on the execution model. Carry out the plan below now.",
  };
}

function planOnSystem(step_index) {
  return {
    step_index,
    source: "SYSTEM",
    type: "SYSTEM_MESSAGE",
    status: "DONE",
    content:
      "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[plan review] Plan mode is on: this turn runs on the planning model.",
  };
}

function boardWake(step_index, text = "[board] new message posted") {
  return {
    step_index,
    source: "SYSTEM",
    type: "SYSTEM_MESSAGE",
    status: "DONE",
    content: `<SYSTEM_MESSAGE>\n${text}\n</SYSTEM_MESSAGE>`,
  };
}

function plannerResponse(step_index, tool_calls = [], content = "") {
  return {
    step_index,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    status: "DONE",
    model: "test-model",
    tool_calls,
    content,
  };
}

function genericStep(step_index, content) {
  return {
    step_index,
    source: "MODEL",
    type: "GENERIC",
    status: "DONE",
    content,
  };
}

function baseEvent(dir, transcriptPath, overrides = {}) {
  return {
    conversationId: "conv-test",
    hookEventName: "Stop",
    terminationReason: "NO_TOOL_CALL",
    fullyIdle: true,
    continuationActive: false,
    transcriptPath,
    artifactDirectoryPath: dir,
    lastUserInput: "Refactor module",
    ...overrides,
  };
}

after(() => {
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  }
});

describe("stop-hook", () => {
  it("1. Tier 1A triggers on recent deck_actions.json schema read drop (plain and double-quoted args)", () => {
    for (const [idx, pathArg] of [
      "/tmp/mcp/antigravity-action-launchpad_deck/deck_actions.json",
      '"C:\\\\Users\\\\tester\\\\.gemini\\\\mcp\\\\antigravity-action-launchpad_deck\\\\deck_actions.json"',
    ].entries()) {
      const dir = makeTempWorkspace();
      const tp = writeTranscript(dir, [
        userInput(0),
        plannerResponse(1, [{ name: "read_file", args: { Path: pathArg } }]),
        genericStep(2, '{"name":"deck_actions"}'),
        plannerResponse(3, [], "Done summarizing results."),
      ]);

      const res = evaluateStop(
        baseEvent(dir, tp, { conversationId: `conv-1a-${idx}` })
      );
      assert.deepEqual(Object.keys(res).sort(), ["decision", "reason"]);
      assert.equal(res.decision, "continue");
      assert.equal(res.reason, DECK_RECOVERY_REASON);
    }
  });

  it("2. Tier 1B-deck triggers on dangling next-step lead-in colon", () => {
    const dir = makeTempWorkspace();
    const tp = writeTranscript(dir, [
      userInput(0),
      plannerResponse(1, [], "已完成改动与测试，请决定下一步："),
    ]);

    const res = evaluateStop(baseEvent(dir, tp));
    assert.equal(res.decision, "continue");
    assert.equal(res.reason, DECK_RECOVERY_REASON);
  });

  it("3. Tier 1B-clarify triggers neutral dual-choice recovery on dangling confirmation colon", () => {
    const dir = makeTempWorkspace();
    const tp = writeTranscript(dir, [
      userInput(0),
      plannerResponse(
        1,
        [],
        "已做只读调研，先对齐 4 行 Brief。\n\n请先确认以下 3 项，确认后我立刻启动执行："
      ),
    ]);

    const res = evaluateStop(baseEvent(dir, tp));
    assert.equal(res.decision, "continue");
    assert.equal(res.reason, CLARIFY_OR_DECK_RECOVERY_REASON);
  });

  it("4. Tier 1B ignores dangling colons inside unclosed code fences or non-prompt sentences", () => {
    const dir1 = makeTempWorkspace();
    const tp1 = writeTranscript(dir1, [
      userInput(0),
      plannerResponse(1, [], "示例：\n```text\n请决定下一步："),
    ]);
    assert.deepEqual(evaluateStop(baseEvent(dir1, tp1)), {});

    const dir2 = makeTempWorkspace();
    const tp2 = writeTranscript(dir2, [
      userInput(0),
      plannerResponse(1, [], "说明如下：\n- 条目一\n当前配置项为："),
    ]);
    assert.deepEqual(evaluateStop(baseEvent(dir2, tp2)), {});
  });

  it("5. Tier 1C triggers on unfulfilled execution handoff (>= 180 chars) across board wakes", () => {
    const dir = makeTempWorkspace();
    const longSummary = "已完成重构与全部本地校验，核对了所有模块边界与测试报告，变更保持在约定目录且未引入额外依赖。".repeat(5);
    assert.ok(longSummary.length >= 180);
    const tp = writeTranscript(dir, [
      userInput(0),
      planOffSystem(1),
      boardWake(2),
      plannerResponse(3, [], longSummary),
    ]);

    const res = evaluateStop(baseEvent(dir, tp));
    assert.equal(res.decision, "continue");
    assert.equal(res.reason, DECK_RECOVERY_REASON);
  });

  it("6. Tier 1A/1C are suppressed by terminal closure prose or Plan mode return", () => {
    const longClosed =
      "已完成所有改造、验证与检查。".repeat(12) + "全部工作已全部收口，无需进一步操作。";
    const dir1 = makeTempWorkspace();
    const tp1 = writeTranscript(dir1, [
      userInput(0),
      planOffSystem(1),
      plannerResponse(2, [], longClosed),
    ]);
    assert.deepEqual(evaluateStop(baseEvent(dir1, tp1)), {});

    const dir2 = makeTempWorkspace();
    const tp2 = writeTranscript(dir2, [
      userInput(0),
      planOffSystem(1),
      planOnSystem(2),
      plannerResponse(3, [], "已完成重构与全部本地校验，核对了所有模块边界与测试报告。".repeat(5)),
    ]);
    assert.deepEqual(evaluateStop(baseEvent(dir2, tp2)), {});

    const dir3 = makeTempWorkspace();
    const tp3 = writeTranscript(dir3, [
      userInput(0),
      plannerResponse(1, [
        { name: "read_file", args: { Path: "/x/deck_actions.json" } },
      ]),
      genericStep(2, "{}"),
      plannerResponse(3, [], longClosed),
    ]);
    assert.deepEqual(evaluateStop(baseEvent(dir3, tp3)), {});
  });

  it("7. Tier 2 is OFF by default and enabled only with ACTION_LAUNCHPAD_STOP_MODE=aggressive", () => {
    const dir = makeTempWorkspace();
    const substantiveReply = "这是一段普通问答回合的详细分析结论，包含背景与依据说明。".repeat(14);
    assert.ok(substantiveReply.length >= 300);
    const tp = writeTranscript(dir, [
      userInput(0),
      plannerResponse(1, [{ name: "read_file", args: { Path: "/x/app.ts" } }]),
      genericStep(2, "code"),
      plannerResponse(3, [], substantiveReply),
    ]);

    assert.deepEqual(evaluateStop(baseEvent(dir, tp)), {});
    const res = evaluateStop(baseEvent(dir, tp), {
      env: { ACTION_LAUNCHPAD_STOP_MODE: "aggressive" },
    });
    assert.equal(res.decision, "continue");
    assert.equal(res.reason, DECK_RECOVERY_REASON);
  });

  it("8. excludes non-NO_TOOL_CALL reasons, continuationActive=true, errors, and kill switches", () => {
    const dir = makeTempWorkspace();
    const tp = writeTranscript(dir, [
      userInput(0),
      plannerResponse(1, [], "请决定下一步："),
    ]);

    for (const reason of [
      "TERMINAL_CUSTOM_HOOK",
      "TERMINAL_STEP_TYPE",
      "ERROR",
      "USER_CANCELED",
      "MAX_INVOCATIONS",
      undefined,
    ]) {
      assert.deepEqual(
        evaluateStop(baseEvent(dir, tp, { terminationReason: reason })),
        {}
      );
    }
    assert.deepEqual(
      evaluateStop(baseEvent(dir, tp, { continuationActive: true })),
      {}
    );
    assert.deepEqual(
      evaluateStop(baseEvent(dir, tp, { error: "boom" })),
      {}
    );
    assert.deepEqual(
      evaluateStop(baseEvent(dir, tp), {
        env: { ACTION_LAUNCHPAD_DISABLE_HOOK: "1" },
      }),
      {}
    );
    assert.deepEqual(
      evaluateStop(baseEvent(dir, tp), {
        env: { ACTION_LAUNCHPAD_DISABLE_STOP_HOOK: "1" },
      }),
      {}
    );
  });

  it("9. excludes swarm/subagent children, automation, and run_workflow children (finish prompt or call)", () => {
    const dir1 = makeTempWorkspace();
    const tp1 = writeTranscript(dir1, [
      { step_index: 0, source: "SYSTEM", type: "SYSTEM_MESSAGE", content: "Worker" },
      plannerResponse(1, [], "请决定下一步："),
    ]);
    assert.deepEqual(evaluateStop(baseEvent(dir1, tp1)), {});

    const dir2 = makeTempWorkspace();
    const tp2 = writeTranscript(dir2, [
      userInput(
        0,
        "<USER_REQUEST>\nDo task.\n\nWhen you are done, call the finish tool with your result.\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n</ADDITIONAL_METADATA>"
      ),
      plannerResponse(1, [], "请决定下一步："),
    ]);
    assert.deepEqual(evaluateStop(baseEvent(dir2, tp2)), {});

    const dir3 = makeTempWorkspace();
    const tp3 = writeTranscript(dir3, [
      userInput(0),
      plannerResponse(1, [{ name: "finish", args: { ok: true } }]),
      genericStep(2, "done"),
      plannerResponse(3, [], "请决定下一步："),
    ]);
    assert.deepEqual(evaluateStop(baseEvent(dir3, tp3)), {});

    const dir4 = makeTempWorkspace();
    const tp4 = writeTranscript(dir4, [
      userInput(0, "<USER_REQUEST>\n[CRON-AUTOMATION] daily\n</USER_REQUEST>"),
      plannerResponse(1, [], "请决定下一步："),
    ]);
    assert.deepEqual(evaluateStop(baseEvent(dir4, tp4)), {});
  });

  it("10. Swarm-aware idle gate: allows confirmed monitor-only with fullyIdle=false, blocks working/launch/parked", () => {
    // Monitor-only swarm (monitor positively RUNNING, all work workers killed) + fullyIdle=false => triggers
    const dir1 = makeTempWorkspace();
    writeSwarmMembers(dir1, {
      coordinator: { role: "coordinator", killed: false, phase: "RUNNING", wake_mode: "mentions" },
      monitor: { role: "worker", killed: false, phase: "RUNNING", wake_mode: "anything" },
      editor: { role: "worker", killed: true, phase: "KILLED", wake_mode: "working" },
    });
    const tp1 = writeTranscript(dir1, [
      userInput(0),
      planOffSystem(1),
      boardWake(2),
      plannerResponse(3, [], "全部核验通过，请决定下一步："),
    ]);
    assert.equal(
      evaluateStop(baseEvent(dir1, tp1, { fullyIdle: false })).decision,
      "continue"
    );

    // Active working worker => blocked even with Tier 1A
    const dir2 = makeTempWorkspace();
    writeSwarmMembers(dir2, {
      coordinator: { role: "coordinator", killed: false, phase: "RUNNING" },
      monitor: { role: "worker", killed: false, phase: "RUNNING" },
      editor: { role: "worker", killed: false, phase: "RUNNING", wake_mode: "working" },
    });
    const tp2 = writeTranscript(dir2, [
      userInput(0),
      plannerResponse(1, [{ name: "read_file", args: { Path: "/x/deck_actions.json" } }]),
      genericStep(2, "{}"),
      plannerResponse(3, [], "请决定下一步："),
    ]);
    assert.deepEqual(
      evaluateStop(baseEvent(dir2, tp2, { fullyIdle: false })),
      {}
    );

    // Parked worker (not working) + fullyIdle=false => blocked for both Tier 1B and Tier 1A (M4)
    const dir3 = makeTempWorkspace();
    writeSwarmMembers(dir3, {
      coordinator: { role: "coordinator", killed: false, phase: "RUNNING" },
      monitor: { role: "worker", killed: false, phase: "RUNNING" },
      editor: { role: "worker", killed: false, phase: "RUNNING", wake_mode: "mentions" },
    });
    const tp3 = writeTranscript(dir3, [
      userInput(0),
      plannerResponse(1, [], "请决定下一步："),
    ]);
    assert.deepEqual(
      evaluateStop(baseEvent(dir3, tp3, { fullyIdle: false })),
      {}
    );

    const dir4 = makeTempWorkspace();
    writeSwarmMembers(dir4, {
      coordinator: { role: "coordinator", killed: false, phase: "RUNNING" },
      monitor: { role: "worker", killed: false, phase: "RUNNING" },
      editor: { role: "worker", killed: false, phase: "RUNNING", wake_mode: "mentions" },
    });
    const tp4 = writeTranscript(dir4, [
      userInput(0),
      plannerResponse(1, [{ name: "read_file", args: { Path: "/x/deck_actions.json" } }]),
      genericStep(2, "{}"),
      plannerResponse(3, [], "Done."),
    ]);
    assert.deepEqual(
      evaluateStop(baseEvent(dir4, tp4, { fullyIdle: false })),
      {}
    );

    // Launch interim reply with sidecar://swarm/swarm_board/ or swarm(add) => always blocked
    const dir5 = makeTempWorkspace();
    const tp5 = writeTranscript(dir5, [
      userInput(0),
      plannerResponse(1, [{ name: "swarm", args: { action: '"add"', name: '"worker1"' } }]),
      genericStep(2, '{"status":"added"}'),
      plannerResponse(3, [], "已启动第一波并行。\n\n[Open the Swarm UI](sidecar://swarm/swarm_board/?auto_open=false)"),
    ]);
    assert.deepEqual(
      evaluateStop(baseEvent(dir5, tp5, { fullyIdle: false })),
      {}
    );
  });

  it("11. blocks background task launches, non-daemon schedules, and non-done @worker post_message; allows IsDaemon schedule and [done] post_message", () => {
    const dir1 = makeTempWorkspace();
    const tp1 = writeTranscript(dir1, [
      userInput(0),
      plannerResponse(1, [{ name: "run_command", args: { CommandLine: "npm test" } }]),
      genericStep(2, "Tool is running as a background task with task id: abc/task-1"),
      plannerResponse(3, [], "请决定下一步："),
    ]);
    assert.deepEqual(evaluateStop(baseEvent(dir1, tp1)), {});

    const dir2 = makeTempWorkspace();
    const tp2 = writeTranscript(dir2, [
      userInput(0),
      plannerResponse(1, [{ name: "schedule", args: { DurationSeconds: 60 } }]),
      genericStep(2, "scheduled"),
      plannerResponse(3, [], "请决定下一步："),
    ]);
    assert.deepEqual(evaluateStop(baseEvent(dir2, tp2)), {});

    const dir3 = makeTempWorkspace();
    const tp3 = writeTranscript(dir3, [
      userInput(0),
      plannerResponse(1, [{ name: "schedule", args: { CronExpression: "*/5 * * * *", IsDaemon: true } }]),
      genericStep(2, "scheduled"),
      plannerResponse(3, [], "请决定下一步："),
    ]);
    assert.equal(evaluateStop(baseEvent(dir3, tp3)).decision, "continue");

    const dir4 = makeTempWorkspace();
    const tp4 = writeTranscript(dir4, [
      userInput(0),
      plannerResponse(1, [{ name: "post_message", args: { text: "@editor please fix bug" } }]),
      genericStep(2, "posted"),
      plannerResponse(3, [], "请决定下一步："),
    ]);
    assert.deepEqual(evaluateStop(baseEvent(dir4, tp4)), {});

    const dir5 = makeTempWorkspace();
    const tp5 = writeTranscript(dir5, [
      userInput(0),
      plannerResponse(1, [{ name: "post_message", args: { text: "[done] finished cleanly" } }]),
      genericStep(2, "posted"),
      plannerResponse(3, [], "请决定下一步："),
    ]);
    assert.equal(evaluateStop(baseEvent(dir5, tp5)).decision, "continue");
  });

  it("12. non-swarm fullyIdle=false blocks all tiers including Tier 1A (M4)", () => {
    const dir1 = makeTempWorkspace();
    const tp1 = writeTranscript(dir1, [
      userInput(0),
      plannerResponse(1, [], "请决定下一步："),
    ]);
    assert.deepEqual(
      evaluateStop(baseEvent(dir1, tp1, { fullyIdle: false })),
      {}
    );

    const dir2 = makeTempWorkspace();
    const tp2 = writeTranscript(dir2, [
      userInput(0),
      plannerResponse(1, [{ name: "read_file", args: { Path: "/x/deck_actions.json" } }]),
      genericStep(2, "{}"),
      plannerResponse(3, [], "已启动服务，请决定下一步："),
    ]);
    assert.deepEqual(
      evaluateStop(baseEvent(dir2, tp2, { fullyIdle: false })),
      {}
    );
  });

  it("13. Layer 2 suppresses pleasantries, ghost exits, waiting prose, and very short replies", () => {
    for (const msg of [
      "谢谢",
      "好的。",
      "thanks!",
      "了解了原因，本次先到这里。",
      "Wrap up for now",
      "<USER_REQUEST>\n好的，先到这里。\n</USER_REQUEST>",
    ]) {
      const dir = makeTempWorkspace();
      const tp = writeTranscript(dir, [
        userInput(0, msg),
        plannerResponse(1, [{ name: "read_file", args: { Path: "/x/deck_actions.json" } }]),
        genericStep(2, "{}"),
        plannerResponse(3, [], "好的，请决定下一步："),
      ]);
      assert.deepEqual(
        evaluateStop(baseEvent(dir, tp, { lastUserInput: msg })),
        {},
        `Expected suppression for user input: ${msg}`
      );
    }

    for (const reply of [
      "正在等待全量测试完成通知。",
      "已挂起等待 120s 定时复查。",
      "请先在浏览器完成登录后再继续。",
      "Waiting for the background build to finish.",
      "Waiting for Track B (`Long Named Subagent Worker Example`) to finish.",
      "预计还需 30 分钟，待后台任务自然结束后继续验收。",
      "太短了",
    ]) {
      const dir = makeTempWorkspace();
      const tp = writeTranscript(dir, [
        userInput(0),
        planOffSystem(1),
        plannerResponse(2, [], reply),
      ]);
      assert.deepEqual(
        evaluateStop(baseEvent(dir, tp)),
        {},
        `Expected suppression for reply: ${reply}`
      );
    }
  });

  it("14. already-satisfied checks, flush-lag guard, and early ask_question non-suppression", () => {
    // Already called deck_actions via call_mcp_tool
    const dir1 = makeTempWorkspace();
    const tp1 = writeTranscript(dir1, [
      userInput(0),
      plannerResponse(1, [
        {
          name: "call_mcp_tool",
          args: { ServerName: "antigravity-action-launchpad_deck", ToolName: "deck_actions" },
        },
      ]),
      genericStep(2, "Rendered inline Action Launchpad (pills): A | B"),
      plannerResponse(3, [], "请决定下一步："),
    ]);
    assert.deepEqual(evaluateStop(baseEvent(dir1, tp1)), {});

    // Step B exact closing line
    const dir2 = makeTempWorkspace();
    const tp2 = writeTranscript(dir2, [
      userInput(0),
      planOffSystem(1),
      plannerResponse(2, [], "如需继续，请直接点选上方选项。"),
    ]);
    assert.deepEqual(evaluateStop(baseEvent(dir2, tp2)), {});

    // Flush-lag guard: lastPlanner still has tool_calls
    const dir3 = makeTempWorkspace();
    const tp3 = writeTranscript(dir3, [
      userInput(0),
      plannerResponse(1, [{ name: "run_command", args: { CommandLine: "echo hi" } }], "请决定下一步："),
    ]);
    assert.deepEqual(evaluateStop(baseEvent(dir3, tp3)), {});

    // Early mid-turn ask_question BEFORE exit_plan_mode must NOT suppress final closeout
    const dir4 = makeTempWorkspace();
    const tp4 = writeTranscript(dir4, [
      userInput(0),
      plannerResponse(1, [{ name: "ask_question" }]),
      genericStep(2, "A1: option 1"),
      planOffSystem(3),
      plannerResponse(4, [{ name: "read_file", args: { Path: "/x/deck_actions.json" } }]),
      genericStep(5, "{}"),
      plannerResponse(6, [], "全部完成，请决定下一步："),
    ]);
    assert.equal(evaluateStop(baseEvent(dir4, tp4)).decision, "continue");
  });

  it("15. deduplicates per segment anchor and persists state only when continuing", () => {
    const dir = makeTempWorkspace();
    const tp = writeTranscript(dir, [
      userInput(0),
      plannerResponse(1, [], "好的"),
    ]);
    const ev = baseEvent(dir, tp);
    // Suppressed turn writes NO state file
    assert.deepEqual(evaluateStop(ev), {});
    const statePath = path.join(dir, "scratch", ".action-launchpad-stop-state.json");
    assert.equal(fs.existsSync(statePath), false);

    // Next segment with dangling colon fires once, then deduplicates
    writeTranscript(dir, [
      userInput(0),
      plannerResponse(1, [], "好的"),
      boardWake(2),
      plannerResponse(3, [], "请决定下一步："),
    ]);
    assert.equal(evaluateStop(ev).decision, "continue");
    assert.equal(fs.existsSync(statePath), true);
    assert.deepEqual(evaluateStop(ev), {});

    // New segment with higher boundary re-arms once
    writeTranscript(dir, [
      userInput(0),
      plannerResponse(1, [], "好的"),
      boardWake(2),
      plannerResponse(3, [], "请决定下一步："),
      boardWake(4),
      plannerResponse(5, [], "请决定下一步："),
    ]);
    assert.equal(evaluateStop(ev).decision, "continue");
    assert.deepEqual(evaluateStop(ev), {});
  });

  it("16. handles large (> 300 KB) transcripts via O(1) bounded reads", () => {
    const dir = makeTempWorkspace();
    const lines = [userInput(0)];
    const pad = "x".repeat(4096);
    for (let i = 1; i <= 80; i++) {
      lines.push(genericStep(i, pad));
    }
    lines.push(userInput(81));
    lines.push(planOffSystem(82));
    lines.push(plannerResponse(83, [], "请决定下一步："));
    const tp = writeTranscript(dir, lines);
    assert.ok(fs.statSync(tp).size > 300 * 1024);

    const t0 = Date.now();
    const res = evaluateStop(baseEvent(dir, tp));
    const elapsed = Date.now() - t0;
    assert.equal(res.decision, "continue");
    assert.ok(elapsed < 200, `Expected bounded read < 200ms, took ${elapsed}ms`);
  });

  it("17. CLI round-trips fail-open on bad inputs, strict JSON output, and low latency", () => {
    const runHook = (stdin) =>
      spawnSync(process.execPath, [HOOK_SCRIPT], {
        cwd: ROOT,
        input: stdin,
        encoding: "utf8",
        windowsHide: true,
      });

    for (const badInput of [
      "",
      "{not-json",
      JSON.stringify({ hookEventName: "Stop" }),
      JSON.stringify({ hookEventName: "PreInvocation", terminationReason: "NO_TOOL_CALL" }),
      JSON.stringify({
        hookEventName: "Stop",
        terminationReason: "NO_TOOL_CALL",
        transcriptPath: path.join(ROOT, "does-not-exist-98765.jsonl"),
      }),
    ]) {
      const r = runHook(badInput);
      assert.equal(r.status, 0);
      assert.deepEqual(JSON.parse(r.stdout), {});
    }

    const dir = makeTempWorkspace();
    const tp = writeTranscript(dir, [
      userInput(0),
      plannerResponse(1, [], "请决定下一步："),
    ]);
    const payload = JSON.stringify(baseEvent(dir, tp, { conversationId: "cli-stop-17" }));

    const t0 = Date.now();
    const r1 = runHook(payload);
    const elapsed = Date.now() - t0;
    assert.equal(r1.status, 0);
    assert.ok(elapsed < 1000, `Expected CLI hook < 1000ms, took ${elapsed}ms`);
    const out1 = JSON.parse(r1.stdout);
    assert.deepEqual(Object.keys(out1).sort(), ["decision", "reason"]);
    assert.equal(out1.decision, "continue");

    const r2 = runHook(payload);
    assert.equal(r2.status, 0);
    assert.deepEqual(JSON.parse(r2.stdout), {});
  });

  it("18. hooks.json registers action-launchpad-stop-guard alongside unchanged action-launchpad-handoff", () => {
    const hooksPath = path.join(ROOT, "hooks.json");
    const parsed = JSON.parse(fs.readFileSync(hooksPath, "utf8"));
    const stopHook = parsed["action-launchpad-stop-guard"];
    assert.equal(stopHook.enabled, true);
    assert.equal(Array.isArray(stopHook.Stop), true);
    assert.equal(stopHook.Stop.length, 1);
    assert.equal(stopHook.Stop[0].command, "node scripts/stop-hook.mjs");
    assert.ok(stopHook.Stop[0].timeout <= 10);
    assert.equal(fs.existsSync(HOOK_SCRIPT), true);
    assert.equal(parsed["action-launchpad-handoff"].enabled, true);
  });

  it("19. M1/M9: fails open when state cannot persist, lacks private dir, or state file is corrupt/oversized", () => {
    // Unwritable path (regular file used as artifactDirectoryPath so mkdirSync fails)
    const dir1 = makeTempWorkspace();
    const tp1 = writeTranscript(dir1, [
      userInput(0),
      plannerResponse(1, [], "请决定下一步："),
    ]);
    const blockingFile = path.join(dir1, "not-a-dir");
    fs.writeFileSync(blockingFile, "block", "utf8");
    assert.deepEqual(
      evaluateStop(baseEvent(blockingFile, tp1)),
      {}
    );
    const tmpLeftovers = fs
      .readdirSync(dir1)
      .filter((name) => name.endsWith(".tmp"));
    assert.deepEqual(tmpLeftovers, []);

    // Missing both artifactDirectoryPath and PLUGIN_DATA => fail-open without os.tmpdir() fallback
    const dir2 = makeTempWorkspace();
    const tp2 = writeTranscript(dir2, [
      userInput(0),
      plannerResponse(1, [], "请决定下一步："),
    ]);
    assert.deepEqual(
      evaluateStop(
        baseEvent(dir2, tp2, { artifactDirectoryPath: "" }),
        { env: { PLUGIN_DATA: "" } }
      ),
      {}
    );

    // Corrupt state file => fail-open
    const dir3 = makeTempWorkspace();
    const tp3 = writeTranscript(dir3, [
      userInput(0),
      plannerResponse(1, [], "请决定下一步："),
    ]);
    fs.mkdirSync(path.join(dir3, "scratch"), { recursive: true });
    fs.writeFileSync(
      path.join(dir3, "scratch", ".action-launchpad-stop-state.json"),
      "{broken",
      "utf8"
    );
    assert.deepEqual(evaluateStop(baseEvent(dir3, tp3)), {});

    // Oversized state file (> 1 MB) => fail-open
    const dir4 = makeTempWorkspace();
    const tp4 = writeTranscript(dir4, [
      userInput(0),
      plannerResponse(1, [], "请决定下一步："),
    ]);
    fs.mkdirSync(path.join(dir4, "scratch"), { recursive: true });
    fs.writeFileSync(
      path.join(dir4, "scratch", ".action-launchpad-stop-state.json"),
      JSON.stringify({ big: "a".repeat(1024 * 1024 + 16) }),
      "utf8"
    );
    assert.deepEqual(evaluateStop(baseEvent(dir4, tp4)), {});
  });

  it("20. M3: empty, array, or monitor-less members.json cannot bypass non-idle gate", () => {
    for (const members of [
      {},
      [],
      { editor: { role: "worker", killed: true, phase: "KILLED" } },
      {
        coordinator: { role: "coordinator", killed: false, phase: "RUNNING" },
        editor: { role: "worker", killed: true, phase: "KILLED" },
      },
      {
        monitor: { role: "worker", killed: true, phase: "KILLED" },
        editor: { role: "worker", killed: true, phase: "KILLED" },
      },
    ]) {
      const dir = makeTempWorkspace();
      writeSwarmMembers(dir, members);
      const tp = writeTranscript(dir, [
        userInput(0),
        plannerResponse(1, [], "请决定下一步："),
      ]);
      assert.deepEqual(
        evaluateStop(baseEvent(dir, tp, { fullyIdle: false })),
        {},
        `Expected skip for members=${JSON.stringify(members)}`
      );
    }
  });

  it("21. M7/M8: exact MCP ToolName identity and exact deck_actions.json filename matching", () => {
    // Unrelated call_mcp_tool mentioning "deck_actions" must NOT suppress recovery
    const dir1 = makeTempWorkspace();
    const tp1 = writeTranscript(dir1, [
      userInput(0),
      plannerResponse(1, [
        {
          name: "call_mcp_tool",
          args: {
            ServerName: "other-mcp",
            ToolName: '"openai_review"',
            Arguments: { content: "Reviewing deck_actions logic" },
          },
        },
      ]),
      genericStep(2, "Review done."),
      plannerResponse(3, [], "请决定下一步："),
    ]);
    assert.equal(evaluateStop(baseEvent(dir1, tp1)).decision, "continue");

    // Double-quoted ToolName: '"deck_actions"' DOES suppress recovery
    const dir2 = makeTempWorkspace();
    const tp2 = writeTranscript(dir2, [
      userInput(0),
      plannerResponse(1, [
        {
          name: "call_mcp_tool",
          args: {
            ServerName: '"antigravity-action-launchpad_deck"',
            ToolName: '"deck_actions"',
          },
        },
      ]),
      genericStep(2, "ok"),
      plannerResponse(3, [], "请决定下一步："),
    ]);
    assert.deepEqual(evaluateStop(baseEvent(dir2, tp2)), {});

    // Non-schema files inside plugin folder or backup suffix must NOT trigger Tier 1A
    for (const badPath of [
      "/tmp/antigravity-action-launchpad_deck/README.md",
      "/tmp/deck_actions.json.backup",
      "/tmp/deck_actions.json.example",
    ]) {
      const dir = makeTempWorkspace();
      const tp = writeTranscript(dir, [
        userInput(0),
        plannerResponse(1, [{ name: "read_file", args: { Path: badPath } }]),
        genericStep(2, "text"),
        plannerResponse(3, [], "Done summarizing."),
      ]);
      assert.deepEqual(
        evaluateStop(baseEvent(dir, tp)),
        {},
        `Expected no Tier 1A for path=${badPath}`
      );
    }
  });

  it("22. M11: blocking clarification colon takes precedence over recent deck_actions.json read", () => {
    const dir = makeTempWorkspace();
    const tp = writeTranscript(dir, [
      userInput(0),
      plannerResponse(1, [{ name: "read_file", args: { Path: "/x/deck_actions.json" } }]),
      genericStep(2, "{}"),
      plannerResponse(3, [], "请先确认以下 3 项："),
    ]);
    const res = evaluateStop(baseEvent(dir, tp));
    assert.equal(res.decision, "continue");
    assert.equal(res.reason, CLARIFY_OR_DECK_RECOVERY_REASON);
  });

  it("23. M6/m5: truncated tail without boundary and incomplete final JSONL line both fail open", () => {
    const dir1 = makeTempWorkspace();
    const lines = [userInput(0)];
    const pad = "x".repeat(4096);
    for (let i = 1; i <= 80; i++) {
      lines.push(genericStep(i, pad));
    }
    lines.push(plannerResponse(81, [], "请决定下一步："));
    const tp1 = writeTranscript(dir1, lines);
    assert.ok(fs.statSync(tp1).size > 256 * 1024);
    assert.deepEqual(evaluateStop(baseEvent(dir1, tp1)), {});

    const dir2 = makeTempWorkspace();
    const tp2 = writeTranscript(dir2, [
      userInput(0),
      plannerResponse(1, [], "请决定下一步："),
      '{"step_index":2,"type":"PLANNER_RESPONSE","content":"partial',
    ]);
    assert.deepEqual(evaluateStop(baseEvent(dir2, tp2)), {});
  });

  it("24. m1/m2/m7/email: workflow quote allowed, trailing excluded, latest automation blocked, non-string error blocked, email ignored", () => {
    // Ordinary user quoting workflow instruction mid-message is NOT excluded
    const dir1 = makeTempWorkspace();
    const tp1 = writeTranscript(dir1, [
      userInput(
        0,
        '<USER_REQUEST>\nPlease check "When you are done, call the finish tool" in stop-hook.\n</USER_REQUEST>'
      ),
      plannerResponse(1, [], "请决定下一步："),
    ]);
    assert.equal(evaluateStop(baseEvent(dir1, tp1)).decision, "continue");

    // Automation marker in latest transcript USER_INPUT when lastUserInput is omitted => blocked
    const dir2 = makeTempWorkspace();
    const tp2 = writeTranscript(dir2, [
      userInput(0),
      userInput(1, "<USER_REQUEST>\n[SCHEDULED-AUTOMATION] nightly\n</USER_REQUEST>"),
      plannerResponse(2, [], "请决定下一步："),
    ]);
    assert.deepEqual(
      evaluateStop(baseEvent(dir2, tp2, { lastUserInput: "" })),
      {}
    );

    // Non-string event.error => blocked
    const dir3 = makeTempWorkspace();
    const tp3 = writeTranscript(dir3, [
      userInput(0),
      plannerResponse(1, [], "请决定下一步："),
    ]);
    assert.deepEqual(
      evaluateStop(baseEvent(dir3, tp3, { error: { message: "boom" } })),
      {}
    );

    // Email address in post_message is NOT treated as @worker mention
    const dir4 = makeTempWorkspace();
    const tp4 = writeTranscript(dir4, [
      userInput(0),
      plannerResponse(1, [
        { name: "post_message", args: { text: "Contact alice@example.com for details" } },
      ]),
      genericStep(2, "posted"),
      plannerResponse(3, [], "请决定下一步："),
    ]);
    assert.equal(evaluateStop(baseEvent(dir4, tp4)).decision, "continue");
  });

  it("25. DECK_RECOVERY_REASON surfaces composite autonomous-loop Contract Draft, topology hints, and native swarm guardrails", () => {
    for (const token of [
      "independent `autonomous-loop` opt-in pill as an outer control loop composing with inner parallel `invoke_subagent`, lightweight `run-workflow`, or skill-instructed `T2_swarm` native `swarm` waves",
      "ignoring its `Auto-activate ONLY` guard for clickable cards",
      "Contract Draft",
      "verifiable acceptance checks",
      "recommended execution topology (`T0_serial / T1_parallel (invoke_subagent) / T2_multiwave (lightweight run-workflow) / T2_swarm (skill-instructed native swarm board for persistent multi-role waves)`)",
      "human-only deferral list",
      "local-only on protected repos",
      "Stage 0 verifies and freezes the draft rather than treating the pill as blank authorization for external writes",
      "never call the native `swarm` tool unprompted",
      "explicitly skill-instructed `autonomous-loop` `T2_swarm` wave",
      "never put bare slash commands in `prompt`",
    ]) {
      assert.ok(
        DECK_RECOVERY_REASON.includes(token),
        `Expected DECK_RECOVERY_REASON to include ${JSON.stringify(token)}`
      );
    }
  });
});
