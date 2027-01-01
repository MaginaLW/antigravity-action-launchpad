import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CLARIFY_OR_DECK_RECOVERY_REASON,
  DECK_FAILED_RECOVERY_REASON,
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

  it("7. Tier 2 is ON in default balanced mode (guarded), opt-out via high-confidence, and stricter-catch in aggressive", () => {
    const dir = makeTempWorkspace();
    const substantiveReply = "这是一段普通问答回合的详细分析结论，包含背景与依据说明。".repeat(14);
    assert.ok(substantiveReply.length >= 300);
    const tp = writeTranscript(dir, [
      userInput(0),
      plannerResponse(1, [{ name: "read_file", args: { Path: "/x/app.ts" } }]),
      genericStep(2, "code"),
      plannerResponse(3, [], substantiveReply),
    ]);

    // Explicit opt-out: high-confidence (and strict) disables Tier 2
    assert.deepEqual(
      evaluateStop(baseEvent(dir, tp, { conversationId: "conv-7-hc" }), {
        env: { ACTION_LAUNCHPAD_STOP_MODE: "high-confidence" },
      }),
      {}
    );
    assert.deepEqual(
      evaluateStop(baseEvent(dir, tp, { conversationId: "conv-7-strict" }), {
        env: { ACTION_LAUNCHPAD_STOP_MODE: "strict" },
      }),
      {}
    );

    // Default balanced mode catches substantive reply >= 300 chars
    const resBalanced = evaluateStop(
      baseEvent(dir, tp, { conversationId: "conv-7-balanced" })
    );
    assert.equal(resBalanced.decision, "continue");
    assert.equal(resBalanced.reason, DECK_RECOVERY_REASON);

    // Short reply (40..119 chars) with a tool call is skipped in balanced mode, caught in aggressive mode
    const dirShortTool = makeTempWorkspace();
    const shortToolReply = "已核查目标配置文件并确认版本字段与当前清单一致，当前仓库工作树保持干净，没有发现异常改动项。";
    assert.ok(shortToolReply.length >= 40 && shortToolReply.length < 120);
    const tpShortTool = writeTranscript(dirShortTool, [
      userInput(0),
      plannerResponse(1, [{ name: "read_file", args: { Path: "/x/app.ts" } }]),
      genericStep(2, "code"),
      plannerResponse(3, [], shortToolReply),
    ]);
    assert.deepEqual(
      evaluateStop(baseEvent(dirShortTool, tpShortTool, { conversationId: "conv-7-short-bal" })),
      {}
    );
    const resAgg = evaluateStop(
      baseEvent(dirShortTool, tpShortTool, { conversationId: "conv-7-short-agg" }),
      { env: { ACTION_LAUNCHPAD_STOP_MODE: "aggressive" } }
    );
    assert.equal(resAgg.decision, "continue");
    assert.equal(resAgg.reason, DECK_RECOVERY_REASON);

    // Medium reply (>= 120 chars) with substantive tool call IS caught in default balanced mode
    const dirMedTool = makeTempWorkspace();
    const medToolReply = "已完成配置文件与脚本语法核验，确认当前分支与远端基线保持一致，所有受影响单元测试和构建校验均已执行通过，暂未发现阻塞项或未提交残留。".repeat(2);
    assert.ok(medToolReply.length >= 120 && medToolReply.length < 300);
    const tpMedTool = writeTranscript(dirMedTool, [
      userInput(0),
      plannerResponse(1, [{ name: "run_command", args: { CommandLine: "npm test" } }]),
      genericStep(2, "ok"),
      plannerResponse(3, [], medToolReply),
    ]);
    const resMed = evaluateStop(
      baseEvent(dirMedTool, tpMedTool, { conversationId: "conv-7-med-bal" })
    );
    assert.equal(resMed.decision, "continue");
    assert.equal(resMed.reason, DECK_RECOVERY_REASON);

    // Casual Q&A without tools (< 300 chars) stays quiet in default balanced mode
    const dirCasual = makeTempWorkspace();
    const casualReply = "这个参数控制本地缓存的最大保留条数，默认值为 64，超过后按最近使用时间淘汰旧记录。";
    assert.ok(casualReply.length >= 40 && casualReply.length < 300);
    const tpCasual = writeTranscript(dirCasual, [
      userInput(0),
      plannerResponse(1, [], casualReply),
    ]);
    assert.deepEqual(
      evaluateStop(baseEvent(dirCasual, tpCasual, { conversationId: "conv-7-casual" })),
      {}
    );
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

  it("25. DECK_RECOVERY_REASON surfaces taskState classification, code-routed loop/swarm, and native swarm guardrails", () => {
    for (const token of [
      "ALWAYS pass `taskState`",
      "done|trivial|blocked|single|multi_step",
      "none|independent|multi_wave",
      "autonomous-loop",
      "Swarm (T2_swarm)",
      "never call native `swarm` unprompted",
      "never bare slash commands in `prompt`",
    ]) {
      assert.ok(
        DECK_RECOVERY_REASON.includes(token),
        `Expected DECK_RECOVERY_REASON to include ${JSON.stringify(token)}`
      );
    }
  });

  it("26. failed deck_actions MCP error triggers Tier 1A-failed recovery unless a later call in segment succeeds", () => {
    // Multi-tool step: update_steps succeeded, deck_actions failed validation -32602
    const dir1 = makeTempWorkspace();
    const tp1 = writeTranscript(dir1, [
      userInput(0),
      plannerResponse(1, [
        { name: "update_steps", args: {} },
        {
          name: "call_mcp_tool",
          args: {
            ServerName: "antigravity-action-launchpad_deck",
            ToolName: "deck_actions",
          },
        },
      ]),
      genericStep(2, "OK"),
      genericStep(
        3,
        'Encountered error in step execution: MCP error -32602: Input validation error: Invalid arguments for tool deck_actions: Invalid option: expected one of "primary"|"neutral"|"ghost"|"danger" at actions[1].tone'
      ),
      plannerResponse(4, [], "已完成全部核对与验证汇总。"),
    ]);
    const res1 = evaluateStop(baseEvent(dir1, tp1, { conversationId: "conv-26-val" }), {
      env: { ACTION_LAUNCHPAD_STOP_MODE: "high-confidence" },
    });
    assert.equal(res1.decision, "continue");
    assert.equal(res1.reason, DECK_FAILED_RECOVERY_REASON);

    // Single-tool deck_actions call failing with generic transport error (without repeating tool name)
    const dir2 = makeTempWorkspace();
    const tp2 = writeTranscript(dir2, [
      userInput(0),
      plannerResponse(1, [
        {
          name: "call_mcp_tool",
          args: {
            ServerName: "antigravity-action-launchpad_deck",
            ToolName: "deck_actions",
          },
        },
      ]),
      genericStep(2, "Encountered error in step execution: MCP error -32000: Connection closed"),
      plannerResponse(3, [], "已完成全部核对与验证汇总。"),
    ]);
    const res2 = evaluateStop(baseEvent(dir2, tp2, { conversationId: "conv-26-conn" }), {
      env: { ACTION_LAUNCHPAD_STOP_MODE: "high-confidence" },
    });
    assert.equal(res2.decision, "continue");
    assert.equal(res2.reason, DECK_FAILED_RECOVERY_REASON);

    // Failed call followed by a successful retry in the same segment => suppressed
    const dir3 = makeTempWorkspace();
    const tp3 = writeTranscript(dir3, [
      userInput(0),
      plannerResponse(1, [
        {
          name: "call_mcp_tool",
          args: {
            ServerName: "antigravity-action-launchpad_deck",
            ToolName: "deck_actions",
          },
        },
      ]),
      genericStep(
        2,
        "Encountered error in step execution: MCP error -32602: Invalid arguments for tool deck_actions"
      ),
      plannerResponse(3, [
        {
          name: "call_mcp_tool",
          args: {
            ServerName: "antigravity-action-launchpad_deck",
            ToolName: "deck_actions",
          },
        },
      ]),
      genericStep(4, "Rendered inline Action Launchpad (pills): Retry | Wrap Up"),
      plannerResponse(5, [], "请决定下一步："),
    ]);
    assert.deepEqual(
      evaluateStop(baseEvent(dir3, tp3, { conversationId: "conv-26-retry-ok" })),
      {}
    );
  });

  it("27. Tier 1B-cue catches explicit Launchpad card/next-step closings while rejecting ordinary directional UI instructions", () => {
    for (const [idx, reply] of [
      "全部离线门禁已通过。\n\n*(可直接从下方快捷卡片选择下一步操作)*",
      "接下来仅余推送分支并创建 Draft PR，请你按需点选下一步。",
      "请选择下方卡片。",
      "请在下方卡片中选择下一步。",
      "请点击下方快捷选项继续。",
      "Build and tests passed. Pick an option below to proceed.",
      "Please choose your next step below.",
    ].entries()) {
      const dir = makeTempWorkspace();
      const tp = writeTranscript(dir, [
        userInput(0),
        plannerResponse(1, [], reply),
      ]);
      const res = evaluateStop(
        baseEvent(dir, tp, { conversationId: `conv-27-cue-${idx}` }),
        { env: { ACTION_LAUNCHPAD_STOP_MODE: "high-confidence" } }
      );
      assert.equal(res.decision, "continue", `Expected Tier 1B-cue hit for: ${reply}`);
      assert.equal(res.reason, DECK_RECOVERY_REASON);
    }

    // Ordinary UI / directional instructions (both suffix and prefix purpose clauses) must NOT trigger in high-confidence mode
    for (const [idx, reply] of [
      "请点击“下一步”。",
      "请在设置中选择对应选项。",
      "请根据预算选择合适的方案。",
      "可以直接点击页面上的卡片。",
      "请点击下方按钮保存设置。",
      "请点击上方按钮返回首页。",
      "请选择下方选项完成注册。",
      "请从下面选项中选择支付方式。",
      "可以点击下方卡片查看商品详情。",
      "要完成注册，请选择下方选项。",
      "要查看商品详情，请点击下方卡片。",
      "如需修改支付方式，请点击下方选项。",
      "打开弹窗后，请点击上方选项。",
      "请参考配置，在下方选项。",
      "Please select an option below to configure your account.",
      "To configure your account, please select an option below.",
      "To filter search results, choose an option below.",
      "To customize notifications, click from the options below.",
    ].entries()) {
      const dir = makeTempWorkspace();
      const tp = writeTranscript(dir, [
        userInput(0),
        plannerResponse(1, [], reply),
      ]);
      assert.deepEqual(
        evaluateStop(baseEvent(dir, tp, { conversationId: `conv-27-neg-${idx}` }), {
          env: { ACTION_LAUNCHPAD_STOP_MODE: "high-confidence" },
        }),
        {},
        `Expected NO high-confidence cue hit for ordinary prose: ${reply}`
      );
    }

    // Unclosed code fence must NOT trigger Tier 1B-cue
    const dirFence = makeTempWorkspace();
    const tpFence = writeTranscript(dirFence, [
      userInput(0),
      plannerResponse(1, [], "示例：\n```md\n*(可直接从下方快捷卡片选择下一步操作)*"),
    ]);
    assert.deepEqual(
      evaluateStop(baseEvent(dirFence, tpFence, { conversationId: "conv-27-fence" }), {
        env: { ACTION_LAUNCHPAD_STOP_MODE: "high-confidence" },
      }),
      {}
    );
  });

  it("28. M1/R2-M1/Q2/m3: mixed-tool result attribution, 1-retry termination, Plan-mode consistency, mode typo safety, and perf", () => {
    // R2-M1 (R3-01): mixed-tool step where deck_actions fails AND read_file quotes success marker => MUST recover
    const dirMixed1 = makeTempWorkspace();
    const tpMixed1 = writeTranscript(dirMixed1, [
      userInput(0),
      plannerResponse(1, [
        {
          name: "call_mcp_tool",
          args: { ServerName: "antigravity-action-launchpad_deck", ToolName: "deck_actions" },
        },
        { name: "read_file", args: { Path: "/repo/scripts/stop-hook.mjs" } },
      ]),
      genericStep(
        2,
        "Created At: 2027-01-01T10:00:00+08:00\nCompleted At: 2027-01-01T10:00:01+08:00\nEncountered error in step execution: MCP error -32602: Input validation error: Invalid arguments for tool deck_actions"
      ),
      genericStep(
        3,
        'Created At: 2027-01-01T10:00:00+08:00\nShowing lines 1-5 of 10\nconst message = "Rendered inline Action Launchpad (pills): demo";'
      ),
      plannerResponse(4, [], "已完成源码检查与说明。"),
    ]);
    const resMixed1 = evaluateStop(baseEvent(dirMixed1, tpMixed1, { conversationId: "conv-28-r3-01" }), {
      env: { ACTION_LAUNCHPAD_STOP_MODE: "high-confidence" },
    });
    assert.equal(resMixed1.decision, "continue");
    assert.equal(resMixed1.reason, DECK_FAILED_RECOVERY_REASON);

    // R2-M1 (R3-02): mixed-tool step where deck_actions fails AND run_command prints fallback marker => MUST recover
    const dirMixed2 = makeTempWorkspace();
    const tpMixed2 = writeTranscript(dirMixed2, [
      userInput(0),
      plannerResponse(1, [
        {
          name: "call_mcp_tool",
          args: { ServerName: "antigravity-action-launchpad_deck", ToolName: "deck_actions" },
        },
        { name: "run_command", args: { CommandLine: "npm test" } },
      ]),
      genericStep(
        2,
        "Encountered error in step execution: MCP error -32602: Invalid arguments for tool deck_actions"
      ),
      genericStep(
        3,
        "Command exited with code 0.\n\nCommand output:\nAction Launchpad (plain-text fallback — host does not advertise io.modelcontextprotocol/ui)"
      ),
      plannerResponse(4, [], "全部测试已运行完毕。"),
    ]);
    const resMixed2 = evaluateStop(baseEvent(dirMixed2, tpMixed2, { conversationId: "conv-28-r3-02" }), {
      env: { ACTION_LAUNCHPAD_STOP_MODE: "high-confidence" },
    });
    assert.equal(resMixed2.decision, "continue");
    assert.equal(resMixed2.reason, DECK_FAILED_RECOVERY_REASON);

    // R2-M1 (R3-03): mixed-tool step where deck_actions succeeds AND unrelated tool errors => MUST skip recovery
    const dirMixed3 = makeTempWorkspace();
    const tpMixed3 = writeTranscript(dirMixed3, [
      userInput(0),
      plannerResponse(1, [
        {
          name: "call_mcp_tool",
          args: { ServerName: "antigravity-action-launchpad_deck", ToolName: "deck_actions" },
        },
        { name: "run_command", args: { CommandLine: "git status" } },
      ]),
      genericStep(
        2,
        "Created At: 2027-01-01T10:00:00+08:00\nCompleted At: 2027-01-01T10:00:01+08:00\nRendered inline Action Launchpad (pills): Proceed | Wrap Up"
      ),
      genericStep(
        3,
        "Encountered error in step execution: Command exited with code 128"
      ),
      plannerResponse(4, [], "请决定下一步："),
    ]);
    assert.deepEqual(
      evaluateStop(baseEvent(dirMixed3, tpMixed3, { conversationId: "conv-28-r3-03" })),
      {}
    );

    // Symmetric mixed-tool envelope checks:
    // (a) deck_actions succeeds + npm test output mentions "failed deck_actions" => MUST skip (no duplicate card)
    const dirMixed4 = makeTempWorkspace();
    const tpMixed4 = writeTranscript(dirMixed4, [
      userInput(0),
      plannerResponse(1, [
        {
          name: "call_mcp_tool",
          args: { ServerName: "antigravity-action-launchpad_deck", ToolName: "deck_actions" },
        },
        { name: "run_command", args: { CommandLine: "npm test" } },
      ]),
      genericStep(2, "Rendered inline Action Launchpad (pills): Go | Stop"),
      genericStep(
        3,
        "Command exited with code 0.\n\nCommand output:\n  ✔ 26. failed deck_actions MCP error triggers recovery"
      ),
      plannerResponse(4, [], "全部测试通过，请决定下一步："),
    ]);
    assert.deepEqual(
      evaluateStop(baseEvent(dirMixed4, tpMixed4, { conversationId: "conv-28-sym-ok" })),
      {}
    );

    // (b) same planner has 2 deck_actions calls (1 succeeds, 1 fails) => MUST skip (no duplicate card)
    const dirMixed5 = makeTempWorkspace();
    const tpMixed5 = writeTranscript(dirMixed5, [
      userInput(0),
      plannerResponse(1, [
        { name: "call_mcp_tool", args: { ServerName: "antigravity-action-launchpad_deck", ToolName: "deck_actions" } },
        { name: "call_mcp_tool", args: { ServerName: "antigravity-action-launchpad_deck", ToolName: "deck_actions" } },
      ]),
      genericStep(2, "Rendered inline Action Launchpad (pills): Go | Stop"),
      genericStep(3, "Encountered error in step execution: MCP error -32602: Invalid arguments for tool deck_actions"),
      plannerResponse(4, [], "请决定下一步："),
    ]);
    assert.deepEqual(
      evaluateStop(baseEvent(dirMixed5, tpMixed5, { conversationId: "conv-28-two-deck" })),
      {}
    );

    // (c) mixed-tool deck_actions fails with multi-line error (tool name on later line) => MUST recover
    const dirMixed6 = makeTempWorkspace();
    const tpMixed6 = writeTranscript(dirMixed6, [
      userInput(0),
      plannerResponse(1, [
        { name: "update_steps", args: {} },
        { name: "call_mcp_tool", args: { ServerName: "antigravity-action-launchpad_deck", ToolName: "deck_actions" } },
      ]),
      genericStep(2, "OK"),
      genericStep(
        3,
        "Created At: 2027-01-01T10:00:00+08:00\nEncountered error in step execution:\nMCP error -32602: Input validation error\ntool: deck_actions"
      ),
      plannerResponse(4, [], "已完成总结。"),
    ]);
    const resMixed6 = evaluateStop(baseEvent(dirMixed6, tpMixed6, { conversationId: "conv-28-multiline" }), {
      env: { ACTION_LAUNCHPAD_STOP_MODE: "high-confidence" },
    });
    assert.equal(resMixed6.decision, "continue");
    assert.equal(resMixed6.reason, DECK_FAILED_RECOVERY_REASON);

    // (d) mixed-tool deck_actions fails with error field only (empty content) => MUST recover
    const dirMixed7 = makeTempWorkspace();
    const tpMixed7 = writeTranscript(dirMixed7, [
      userInput(0),
      plannerResponse(1, [
        { name: "update_steps", args: {} },
        { name: "call_mcp_tool", args: { ServerName: "antigravity-action-launchpad_deck", ToolName: "deck_actions" } },
      ]),
      genericStep(2, "OK"),
      {
        step_index: 3,
        source: "MODEL",
        type: "GENERIC",
        status: "ERROR",
        error: "MCP error -32602: Invalid arguments for tool deck_actions",
        content: "",
      },
      plannerResponse(4, [], "已完成总结。"),
    ]);
    const resMixed7 = evaluateStop(baseEvent(dirMixed7, tpMixed7, { conversationId: "conv-28-errfield" }), {
      env: { ACTION_LAUNCHPAD_STOP_MODE: "high-confidence" },
    });
    assert.equal(resMixed7.decision, "continue");
    assert.equal(resMixed7.reason, DECK_FAILED_RECOVERY_REASON);

    // Q2: if the recovery retry ALSO fails on the same segment, 2nd Stop MUST terminate cleanly (1-retry cap)
    const dir1 = makeTempWorkspace();
    const tp1 = writeTranscript(dir1, [
      userInput(0),
      plannerResponse(1, [{ name: "read_file", args: { Path: "/repo/scripts/stop-hook.mjs" } }]),
      genericStep(2, 'if (content.includes("Rendered inline Action Launchpad")) return {};'),
      plannerResponse(3, [
        {
          name: "call_mcp_tool",
          args: { ServerName: "antigravity-action-launchpad_deck", ToolName: "deck_actions" },
        },
      ]),
      genericStep(
        4,
        "Encountered error in step execution: MCP error -32602: Input validation error: Invalid arguments for tool deck_actions"
      ),
      plannerResponse(5, [], "已阅读源码并完成总结。"),
    ]);
    const ev1 = baseEvent(dir1, tp1, { conversationId: "conv-28-q2" });
    const firstTry = evaluateStop(ev1, {
      env: { ACTION_LAUNCHPAD_STOP_MODE: "high-confidence" },
    });
    assert.equal(firstTry.decision, "continue");
    assert.equal(firstTry.reason, DECK_FAILED_RECOVERY_REASON);

    writeTranscript(dir1, [
      userInput(0),
      plannerResponse(1, [{ name: "read_file", args: { Path: "/repo/scripts/stop-hook.mjs" } }]),
      genericStep(2, 'if (content.includes("Rendered inline Action Launchpad")) return {};'),
      plannerResponse(3, [
        {
          name: "call_mcp_tool",
          args: { ServerName: "antigravity-action-launchpad_deck", ToolName: "deck_actions" },
        },
      ]),
      genericStep(
        4,
        "Encountered error in step execution: MCP error -32602: Input validation error: Invalid arguments for tool deck_actions"
      ),
      plannerResponse(5, [], "已阅读源码并完成总结。"),
      plannerResponse(6, [
        {
          name: "call_mcp_tool",
          args: { ServerName: "antigravity-action-launchpad_deck", ToolName: "deck_actions" },
        },
      ]),
      genericStep(7, "Encountered error in step execution: MCP error -32000: Server unavailable"),
      plannerResponse(8, [], "重试仍失败，先结束本轮。"),
    ]);
    assert.deepEqual(
      evaluateStop(ev1, { env: { ACTION_LAUNCHPAD_STOP_MODE: "high-confidence" } }),
      {}
    );

    // R2-m1 (R3-09 & R3-10): active Plan mode suppresses deck tiers (1A, 1A-failed, 1B-deck, 1B-cue, 2) while keeping 1B-clarify
    const dirPlanDeck = makeTempWorkspace();
    const tpPlanDeck = writeTranscript(dirPlanDeck, [
      userInput(0),
      planOnSystem(1),
      plannerResponse(2, [{ name: "read_file", args: { Path: "/x/deck_actions.json" } }]),
      genericStep(3, "{}"),
      plannerResponse(4, [], "方案已整理完成，请拍板："),
    ]);
    assert.deepEqual(
      evaluateStop(baseEvent(dirPlanDeck, tpPlanDeck, { conversationId: "conv-28-plan-deck" })),
      {}
    );
    const dirPlanClarify = makeTempWorkspace();
    const tpPlanClarify = writeTranscript(dirPlanClarify, [
      userInput(0),
      planOnSystem(1),
      plannerResponse(2, [], "请先确认以下 2 项："),
    ]);
    const resPlanClarify = evaluateStop(
      baseEvent(dirPlanClarify, tpPlanClarify, { conversationId: "conv-28-plan-clarify" })
    );
    assert.equal(resPlanClarify.decision, "continue");
    assert.equal(resPlanClarify.reason, CLARIFY_OR_DECK_RECOVERY_REASON);

    // R2-m2 (R3-11): misspelled explicit ACTION_LAUNCHPAD_STOP_MODE fails conservative (high-confidence), not balanced
    const dirTypo = makeTempWorkspace();
    const longReply = "这是一段普通问答回合的详细分析结论，包含背景与依据说明。".repeat(14);
    const tpTypo = writeTranscript(dirTypo, [
      userInput(0),
      plannerResponse(1, [], longReply),
    ]);
    for (const typo of ["high_confidence", "high-confidance", "disabled"]) {
      assert.deepEqual(
        evaluateStop(baseEvent(dirTypo, tpTypo, { conversationId: `conv-28-typo-${typo}` }), {
          env: { ACTION_LAUNCHPAD_STOP_MODE: typo },
        }),
        {},
        `Expected misspelled mode ${typo} to stay conservative`
      );
    }

    // m3: huge punctuation-heavy tail stays bounded and fast (< 100ms)
    const dir3 = makeTempWorkspace();
    const hugePunct = "*".repeat(50000) + "a";
    const tp3 = writeTranscript(dir3, [
      userInput(0),
      plannerResponse(1, [], hugePunct),
    ]);
    const t0 = Date.now();
    evaluateStop(baseEvent(dir3, tp3, { conversationId: "conv-28-perf" }), {
      env: { ACTION_LAUNCHPAD_STOP_MODE: "high-confidence" },
    });
    assert.ok(Date.now() - t0 < 100, "Expected bounded tail evaluation < 100ms");
  });
});
