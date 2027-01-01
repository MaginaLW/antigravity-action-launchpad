import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const smokeDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "al-smoke-data-"));

const uiTransport = new StdioClientTransport({
  command: process.execPath,
  args: [
    "--no-warnings=ExperimentalWarning",
    path.join(ROOT, "dist", "server.mjs"),
    `--data-dir=${smokeDataDir}`,
  ],
  env: {
    ...process.env,
    ACTION_LAUNCHPAD_DISABLE_HOTKEY: "1",
  },
});

const client = new Client(
  { name: "deck-smoke-test-ui", version: "1.0.0" },
  {
    capabilities: {
      extensions: {
        "io.modelcontextprotocol/ui": {
          mimeTypes: ["text/html;profile=mcp-app"],
        },
      },
    },
  }
);
await client.connect(uiTransport);

const { tools } = await client.listTools();
console.log(`Tools registered (${tools.length}):`, tools.map((t) => t.name).join(", "));

const deckTool = tools.find((t) => t.name === "deck_actions");
const dismissTool = tools.find((t) => t.name === "deck_dismiss_orchestration");
if (!deckTool || !dismissTool || tools.length !== 2) {
  throw new Error(`Expected deck_actions + app-only deck_dismiss_orchestration, got: ${tools.map((t) => t.name).join(", ")}`);
}
const dismissVis = dismissTool._meta?.ui?.visibility;
if (!Array.isArray(dismissVis) || dismissVis.length !== 1 || dismissVis[0] !== "app") {
  throw new Error(`deck_dismiss_orchestration must be app-only (visibility: ['app']), got: ${JSON.stringify(dismissVis)}`);
}
const uri = deckTool._meta?.ui?.resourceUri;
if (uri !== "ui://antigravity-action-launchpad/actions.html") {
  throw new Error(`Unexpected resourceUri: ${uri}`);
}
if (deckTool._meta?.["com.google.antigravity/ui"]?.entrypoints) {
  throw new Error("deck_actions should stay inline-only (no sidebar or side pane entrypoints)");
}
if (!deckTool.inputSchema?.properties?.actions?.items?.properties?.skill) {
  throw new Error("deck_actions inputSchema is missing optional actions[].skill property");
}
const actionItemSchema = deckTool.inputSchema?.properties?.actions?.items;
const toneEnum = actionItemSchema?.properties?.tone?.enum;
if (
  !Array.isArray(toneEnum) ||
  toneEnum.join(",") !== "primary,neutral,ghost,danger"
) {
  throw new Error(`Unexpected actions[].tone enum in JSON Schema: ${JSON.stringify(toneEnum)}`);
}
if (Array.isArray(actionItemSchema?.required) && actionItemSchema.required.includes("tone")) {
  throw new Error("actions[].tone must remain optional in generated JSON Schema");
}
if (!deckTool.inputSchema?.properties?.taskState?.properties?.remaining) {
  throw new Error("deck_actions inputSchema is missing taskState.remaining property");
}
const desc = String(deckTool.description ?? "");
for (const token of [
  "ALWAYS pass `taskState`",
  "done|trivial|blocked|single|multi_step",
  "none|independent|multi_wave",
  "autonomous-loop",
  "Swarm (T2_swarm)",
  "3-field Stage 0 seed",
  "0 skills on routine L0",
  "never suggest `ship` with unresolved conflicts",
  "external third-party/paid API skills",
  "restricted or privacy-protected repos",
  "never bare slash commands",
  "never call native `swarm` unprompted",
]) {
  if (!desc.includes(token)) {
    throw new Error(`deck_actions description is missing expected routing/guardrail cue: ${token}`);
  }
}

const { resources } = await client.listResources();
console.log(`Resources registered (${resources.length}):`, resources.map((r) => r.uri).join(", "));
if (resources.length !== 1 || resources[0].uri !== "ui://antigravity-action-launchpad/actions.html") {
  throw new Error(`Expected only actions.html resource, got: ${resources.map((r) => r.uri).join(", ")}`);
}

const read = await client.readResource({ uri: resources[0].uri });
const content = read.contents[0];
if (content.mimeType !== "text/html;profile=mcp-app") {
  throw new Error(`Bad MIME type: ${content.mimeType}`);
}
if (!content.text || content.text.length < 500 || content.text.length > 10 * 1024 * 1024) {
  throw new Error(`Invalid HTML size: ${content.text?.length}`);
}
if (
  !content.text.includes("al-list") ||
  !content.text.includes("al-inspector") ||
  !content.text.includes("al-insp-kbd") ||
  !content.text.includes("al-details-toggle") ||
  !content.text.includes("al-why-pill") ||
  !content.text.includes("al-row-sub") ||
  !content.text.includes("al-choices") ||
  !content.text.includes("al-chip-group") ||
  !content.text.includes("al-inputs") ||
  !content.text.includes("al-input-wrap") ||
  !content.text.includes("al-input-tools") ||
  !content.text.includes("al-input-fill") ||
  !content.text.includes("al-input-copy") ||
  !content.text.includes("data-example") ||
  !content.text.includes("al-input") ||
  !content.text.includes("al-custom-row") ||
  !content.text.includes("al-custom-input") ||
  !content.text.includes("al-custom-send") ||
  !content.text.includes("al-orch-strip") ||
  !content.text.includes("al-orch-copy") ||
  !content.text.includes("al-orch-dismiss")
) {
  throw new Error("Built actions.html is missing Flush Command List, Orchestration Strip, ChoicePicker, TextInput, CustomReply, or Live Inspector hooks");
}
console.log(`  OK resource ${resources[0].uri} (${(content.text.length / 1024).toFixed(1)} KB, ${content.mimeType})`);

const ghostCheck = await client.callTool({
  name: "deck_actions",
  arguments: {
    heading: "Next Steps",
    choices: [
      {
        id: "target",
        label: "Target",
        required: true,
        options: [
          { value: "local", label: "Local Mac" },
          { value: "remote", label: "Both Macs" },
        ],
        selected: ["local", "remote"],
      },
      {
        id: "checks",
        label: "Checks",
        multiple: true,
        options: [
          { value: "smoke", label: "Smoke tests" },
          { value: "detect", label: "Design lint" },
        ],
        selected: ["smoke", "unknown"],
      },
    ],
    inputs: [
      {
        id: "branch",
        label: "Branch",
        placeholder: "feat/my-branch",
        value: "  feat/deck-inputs  ",
        required: true,
        maxLength: 40,
      },
    ],
    toggles: [{ id: "a", label: "Check option A", checked: true }],
    actions: [
      {
        id: "go",
        label: "Run selected checks",
        sublabel: "Apply checked options & verify",
        badge: "Safe",
        prompt: "go",
        tone: "primary",
        hint: "Applies the checked options and runs verification.",
        why: "Best when you want to confirm everything passes before moving on.",
        appliesToggles: true,
      },
      {
        id: "alt",
        label: "Review plan first",
        sublabel: "Inspect steps before editing files",
        badge: "Read-only",
        prompt: "/plan",
        tone: "neutral",
        hint: "Walks through each step before touching files.",
        why: "Safer if you want to check scope and tradeoffs before editing.",
      },
      {
        id: "exit",
        label: "Wrap Up",
        prompt: "done",
        tone: "ghost",
        hint: "Closes out here without running another step.",
        appliesToggles: false,
      },
    ],
  },
});
if (
  ghostCheck.isError ||
  ghostCheck.structuredContent?.actions?.[2]?.tone !== "ghost" ||
  ghostCheck.structuredContent?.actions?.[0]?.sublabel !== "Apply checked options & verify" ||
  ghostCheck.structuredContent?.actions?.[0]?.badge !== "Safe" ||
  ghostCheck.structuredContent?.actions?.[0]?.hint !== "Applies the checked options and runs verification." ||
  ghostCheck.structuredContent?.actions?.[0]?.why !== "Best when you want to confirm everything passes before moving on." ||
  ghostCheck.structuredContent?.choices?.length !== 2 ||
  ghostCheck.structuredContent?.choices?.[0]?.selected?.length !== 1 ||
  ghostCheck.structuredContent?.choices?.[0]?.selected?.[0] !== "local" ||
  ghostCheck.structuredContent?.choices?.[1]?.selected?.length !== 1 ||
  ghostCheck.structuredContent?.choices?.[1]?.selected?.[0] !== "smoke" ||
  ghostCheck.structuredContent?.inputs?.length !== 1 ||
  ghostCheck.structuredContent?.inputs?.[0]?.value !== "feat/deck-inputs" ||
  ghostCheck.structuredContent?.inputs?.[0]?.maxLength !== 40
) {
  throw new Error(`deck_actions ghost/choices/inputs/sublabel/badge/hint/why/appliesToggles check failed: ${JSON.stringify(ghostCheck)}`);
}
console.log("  OK deck_actions supports choices, inputs (sanitization/maxLength), tone:'ghost', sublabel, badge, hint, why, and appliesToggles");

const emptyCheck = await client.callTool({ name: "deck_actions", arguments: {} });
const uiText = emptyCheck.content?.[0]?.text ?? "";
if (
  emptyCheck.isError ||
  !uiText.startsWith("Rendered inline Action Launchpad (pills):") ||
  emptyCheck.structuredContent?.allowCustom !== true ||
  !Array.isArray(emptyCheck.structuredContent?.actions) ||
  emptyCheck.structuredContent.actions.some((a) => String(a.prompt ?? "").trimStart().startsWith("/"))
) {
  throw new Error(`UI-capable deck_actions({}) failed: ${JSON.stringify(emptyCheck)}`);
}
console.log(`  OK UI-capable host deck_actions({}) -> ${uiText}`);

const maxSlug = `a${"b".repeat(63)}`;
const tooLongSlug = `a${"b".repeat(64)}`;
const skillZhCheck = await client.callTool({
  name: "deck_actions",
  arguments: {
    heading: "下一步建议",
    actions: [
      {
        id: "debug",
        label: "定位报错根因",
        skill: "systematic-debugging",
        prompt: "按 systematic-debugging 技能定位根因并做最小修复。",
        tone: "primary",
        why: "连续报错时先查根因最快。",
        hint: "收集证据并做最小修复。",
      },
    ],
  },
});
if (
  skillZhCheck.isError ||
  skillZhCheck.structuredContent?.actions?.[0]?.skill !== "systematic-debugging" ||
  skillZhCheck.structuredContent?.actions?.[0]?.badge !== "技能 · systematic-debugging"
) {
  throw new Error(`Chinese skill badge derivation failed: ${JSON.stringify(skillZhCheck)}`);
}

const skillEnCheck = await client.callTool({
  name: "deck_actions",
  arguments: {
    heading: "Next Actions",
    actions: [
      {
        id: "polish",
        label: "Polish draft",
        skill: "paper-polish",
        badge: "   ",
        prompt: "Use paper-polish to tighten the draft.",
        tone: "primary",
      },
      {
        id: "review",
        label: "Review diff",
        skill: "git-review",
        badge: "Read-only",
        prompt: "Use git-review on the current diff.",
        tone: "neutral",
      },
      {
        id: "bad",
        label: "Run checks",
        skill: "../bad skill",
        badge: "Safe",
        prompt: "Run the test suite.",
        tone: "neutral",
      },
      {
        id: "max-slug",
        label: "Valid max slug",
        skill: maxSlug,
        prompt: "Run max slug skill.",
        tone: "neutral",
      },
      {
        id: "over-slug",
        label: "Overlong slug",
        skill: tooLongSlug,
        prompt: "Run overlong slug fallback.",
        tone: "neutral",
      },
    ],
  },
});
const skillEnActions = skillEnCheck.structuredContent?.actions ?? [];
if (
  skillEnCheck.isError ||
  skillEnActions[0]?.skill !== "paper-polish" ||
  skillEnActions[0]?.badge !== "Skill · paper-polish" ||
  skillEnActions[1]?.skill !== "git-review" ||
  skillEnActions[1]?.badge !== "Read-only" ||
  skillEnActions[2]?.skill !== undefined ||
  "skill" in (skillEnActions[2] ?? {}) ||
  skillEnActions[2]?.badge !== "Safe" ||
  skillEnActions[3]?.skill !== maxSlug ||
  skillEnActions[3]?.badge !== `Skill · ${maxSlug}` ||
  skillEnActions[4]?.skill !== undefined ||
  "skill" in (skillEnActions[4] ?? {}) ||
  "badge" in (skillEnActions[4] ?? {})
) {
  throw new Error(`English skill normalization checks failed: ${JSON.stringify(skillEnCheck)}`);
}
console.log("  OK deck_actions skill validation, badge precedence, and default prompt checks");

const customOptsCheck = await client.callTool({
  name: "deck_actions",
  arguments: {
    allowCustom: false,
    customPlaceholder: "Custom note",
  },
});
if (
  customOptsCheck.isError ||
  customOptsCheck.structuredContent?.allowCustom !== false ||
  customOptsCheck.structuredContent?.customPlaceholder !== "Custom note"
) {
  throw new Error(`deck_actions allowCustom/customPlaceholder check failed: ${JSON.stringify(customOptsCheck)}`);
}
console.log("  OK deck_actions supports allowCustom and customPlaceholder");

// End-to-end deterministic taskState -> combined Loop + Swarm orchestration strip + app-only dismiss
const orchCheck = await client.callTool({
  name: "deck_actions",
  arguments: {
    heading: "下一步建议",
    taskState: {
      remaining: "multi_step",
      parallel: "multi_wave",
      goalSeed: "完成前端 UI 与服务端路由双模块改造",
    },
    actions: [
      { id: "step1", label: "先写路由单测", prompt: "运行路由单测", tone: "primary" },
    ],
  },
});
const orch = orchCheck.structuredContent?.orchestration;
if (
  orchCheck.isError ||
  !orch ||
  orch.kind !== "combined_loop_swarm" ||
  orch.topology !== "T2_swarm" ||
  orch.copyCommand !== "/swarm" ||
  !orch.dismissToken ||
  !orch.prompt.includes("autonomous-loop")
) {
  throw new Error(`Orchestration strip synthesis failed: ${JSON.stringify(orchCheck)}`);
}
const forgedDismiss = await client.callTool({
  name: "deck_dismiss_orchestration",
  arguments: {
    sessionHash: orch.sessionHash,
    goalFingerprint: orch.goalFingerprint,
    dismissToken: "000000000000000000000000",
  },
});
if (forgedDismiss.structuredContent?.ok !== false || forgedDismiss.structuredContent?.reason !== "invalid_token") {
  throw new Error(`Expected forged dismissToken rejection, got: ${JSON.stringify(forgedDismiss)}`);
}
const dismissRes = await client.callTool({
  name: "deck_dismiss_orchestration",
  arguments: {
    sessionHash: orch.sessionHash,
    goalFingerprint: orch.goalFingerprint,
    dismissToken: orch.dismissToken,
  },
});
if (dismissRes.isError || dismissRes.structuredContent?.ok !== true) {
  throw new Error(`deck_dismiss_orchestration failed: ${JSON.stringify(dismissRes)}`);
}
const afterDismiss = await client.callTool({
  name: "deck_actions",
  arguments: {
    heading: "下一步建议",
    taskState: {
      remaining: "multi_step",
      parallel: "multi_wave",
      goalSeed: "完成前端 UI 与服务端路由双模块改造",
    },
    actions: [
      { id: "step1", label: "先写路由单测", prompt: "运行路由单测", tone: "primary" },
    ],
  },
});
if (afterDismiss.structuredContent?.orchestration) {
  throw new Error(`Expected dismissed goal to stay suppressed, got: ${JSON.stringify(afterDismiss.structuredContent.orchestration)}`);
}
console.log("  OK deck_actions taskState synthesis, T2_swarm handoff, and app-only silent dismissal");

await client.close();

// Non-UI host check (e.g. Antigravity IDE, Antigravity CLI, or plain-text MCP clients)
const plainTransport = new StdioClientTransport({
  command: process.execPath,
  args: [
    "--no-warnings=ExperimentalWarning",
    path.join(ROOT, "dist", "server.mjs"),
    `--data-dir=${smokeDataDir}`,
  ],
  env: {
    ...process.env,
    ACTION_LAUNCHPAD_DISABLE_HOTKEY: "1",
  },
});
const plainClient = new Client({ name: "deck-smoke-test-plain", version: "1.0.0" });
await plainClient.connect(plainTransport);

const fallbackPills = await plainClient.callTool({
  name: "deck_actions",
  arguments: {
    heading: "Next Steps",
    choices: [
      {
        id: "target",
        label: "Target",
        required: true,
        options: [
          { value: "local", label: "Local Mac" },
          { value: "remote", label: "Both Macs" },
        ],
        selected: ["local"],
      },
    ],
    inputs: [{ id: "branch", label: "Branch", value: "feat/ide-fallback", required: true }],
    toggles: [{ id: "tests", label: "Run smoke tests", checked: true }],
    actions: [
      {
        id: "run",
        label: "Run selected checks",
        sublabel: "Verify local & remote",
        badge: "Safe",
        prompt: "go",
        tone: "primary",
        why: "Confirms everything builds cleanly before pushing.",
        hint: "Runs build and stdio smoke tests.",
      },
      {
        id: "wrap",
        label: "Wrap Up",
        prompt: "done",
        tone: "ghost",
        hint: "Closes out without extra steps.",
      },
    ],
  },
});
const fallbackText = fallbackPills.content?.[0]?.text ?? "";
if (
  fallbackPills.isError ||
  fallbackText.includes("Rendered inline Action Launchpad") ||
  !fallbackText.includes("plain-text fallback") ||
  !fallbackText.includes("1. Run selected checks — Verify local & remote [Recommended | Safe]") ||
  !fallbackText.includes("Why: Confirms everything builds cleanly before pushing.") ||
  !fallbackText.includes("What: Runs build and stdio smoke tests.") ||
  !fallbackText.includes("- Wrap Up: Closes out without extra steps.") ||
  !fallbackText.includes("Target (single, required): Local Mac (selected) | Both Macs") ||
  !fallbackText.includes('Branch (required): "feat/ide-fallback"') ||
  !fallbackText.includes("[x] Run smoke tests")
) {
  throw new Error(`Non-UI host plain-text fallback check failed:\n${fallbackText}`);
}

const fallbackApproval = await plainClient.callTool({
  name: "deck_actions",
  arguments: {
    mode: "approval",
    heading: "Deploy Production",
    summary: "Applies pending SQL migrations and restarts workers.",
    risk: "high",
    targets: ["migrations/004.sql", "api-worker"],
    actions: [
      {
        id: "deploy",
        label: "Apply migration & deploy",
        prompt: "deploy",
        tone: "danger",
        why: "Unblocks the v1.1 rollout.",
        hint: "Runs migrations and restarts production workers.",
      },
    ],
  },
});
const approvalText = fallbackApproval.content?.[0]?.text ?? "";
if (
  fallbackApproval.isError ||
  !approvalText.includes("Deploy Production [HIGH RISK]") ||
  !approvalText.includes("Targets: migrations/004.sql, api-worker") ||
  !approvalText.includes("Danger — confirm before running")
) {
  throw new Error(`Non-UI host approval fallback check failed:\n${approvalText}`);
}
console.log("  OK non-UI host (Antigravity IDE / CLI) falls back to numbered Why/What list & approval summary");

const fallbackSkills = await plainClient.callTool({
  name: "deck_actions",
  arguments: {
    heading: "Next Steps",
    actions: [
      {
        id: "debug",
        label: "Trace failure",
        skill: "systematic-debugging",
        prompt: "Use systematic-debugging to trace the root cause.",
        tone: "primary",
      },
      {
        id: "ship",
        label: "Deliver release",
        badge: "flagship",
        skill: "ship",
        prompt: "Use ship to deliver the release.",
        tone: "neutral",
      },
      {
        id: "sublabel-dedup",
        label: "Inspect diff",
        sublabel: "Skill · git-review",
        badge: "Read-only",
        skill: "git-review",
        prompt: "Use git-review to inspect the diff.",
        tone: "neutral",
      },
    ],
  },
});
const fallbackSkillsText = fallbackSkills.content?.[0]?.text ?? "";
if (
  fallbackSkills.isError ||
  !fallbackSkillsText.includes("1. Trace failure [Recommended | Skill · systematic-debugging]") ||
  fallbackSkillsText.includes("Skill · systematic-debugging | Skill · systematic-debugging") ||
  !fallbackSkillsText.includes("2. Deliver release [flagship | Skill · ship]") ||
  !fallbackSkillsText.includes("3. Inspect diff — Skill · git-review [Read-only]") ||
  fallbackSkillsText.includes("[Read-only | Skill · git-review]")
) {
  throw new Error(`Non-UI host skill fallback check failed:\n${fallbackSkillsText}`);
}
console.log("  OK non-UI host skill fallback avoids duplicates and handles substring collisions");

const fallbackOrch = await plainClient.callTool({
  name: "deck_actions",
  arguments: {
    heading: "Next Steps",
    taskState: { remaining: "multi_step", parallel: "multi_wave", goalSeed: "Migrate API & UI" },
    actions: [{ id: "a1", label: "Run tests", prompt: "Run tests", tone: "primary" }],
  },
});
const fallbackOrchText = fallbackOrch.content?.[0]?.text ?? "";
if (
  fallbackOrch.isError ||
  !fallbackOrchText.includes("Orchestration: Autonomous Loop + Swarm") ||
  !fallbackOrchText.includes("Direct command: /swarm")
) {
  throw new Error(`Non-UI host orchestration fallback failed:\n${fallbackOrchText}`);
}
console.log("  OK non-UI host includes Orchestration + Direct command fallback");

// Verify server-side actions[].tone alias coercion (prototype-safe Map lookup, canonical schema preserved)
const coercedRes = await plainClient.callTool({
  name: "deck_actions",
  arguments: {
    heading: "Tone Coercion Check",
    actions: [
      { id: "a1", label: "Run primary", prompt: "go", tone: "PRIMARY" },
      { id: "a2", label: "Run secondary", prompt: "check", tone: "secondary" },
      { id: "a3", label: "Run default", prompt: "inspect", tone: "default" },
      { id: "a4", label: "Run destructive", prompt: "delete", tone: "destructive" },
      { id: "a5", label: "Run subtle", prompt: "done", tone: "subtle" },
      { id: "a6", label: "Run unknown", prompt: "other", tone: "custom-weird-tone" },
      { id: "a7", label: "Run blank", prompt: "blank", tone: "" },
      { id: "a8", label: "Run null", prompt: "null", tone: null },
      { id: "a9", label: "Run constructor", prompt: "ctor", tone: "constructor" },
      { id: "a10", label: "Run proto", prompt: "proto", tone: "__proto__" },
      { id: "a11", label: "Run padded ctor", prompt: "ctor2", tone: " CONSTRUCTOR " },
      { id: "a12", label: "Run toString", prompt: "tostr", tone: "toString" },
    ],
  },
});
if (coercedRes.isError) {
  throw new Error(`Tone alias coercion unexpectedly failed: ${JSON.stringify(coercedRes)}`);
}
const coercedActions = coercedRes.structuredContent?.actions ?? [];
const actualTones = coercedActions.map((a) => a.tone ?? null);
const expectedTones = [
  "primary",
  "neutral",
  "neutral",
  "danger",
  "ghost",
  "neutral",
  null,
  null,
  "neutral",
  "neutral",
  "neutral",
  "neutral",
];
if (JSON.stringify(actualTones) !== JSON.stringify(expectedTones)) {
  throw new Error(`Unexpected coerced tones: got ${JSON.stringify(actualTones)}, expected ${JSON.stringify(expectedTones)}`);
}
for (const badTone of [123, true, {}, []]) {
  let errMsg = "";
  try {
    const badToneRes = await plainClient.callTool({
      name: "deck_actions",
      arguments: {
        heading: "Bad Tone Type",
        actions: [{ id: "bad", label: "Bad", prompt: "bad", tone: badTone }],
      },
    });
    if (badToneRes.isError) {
      errMsg = String(badToneRes.content?.[0]?.text ?? "");
    }
  } catch (err) {
    errMsg = String(err?.message ?? err);
  }
  if (!errMsg || !/(?:-32602|Input validation error|Invalid arguments)/i.test(errMsg) || !errMsg.includes("tone")) {
    throw new Error(
      `Expected schema validation error mentioning tone for non-string tone=${JSON.stringify(badTone)}, got: ${errMsg || "no error"}`
    );
  }
}
console.log("  OK actions[].tone alias coercion is prototype-safe, accepts null/blank omission, and rejects non-string types");

await plainClient.close();
fs.rmSync(smokeDataDir, { recursive: true, force: true });
console.log("ALL MCP SMOKE TESTS PASSED.");
