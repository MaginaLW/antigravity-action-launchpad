import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  getUiCapability,
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import {
  computeCallCorrelationKey,
  dismissGoalInLedger,
  evaluateOrchestrationWithPersistence,
  loadSessionContext,
  OrchestrationSuggestion,
} from "./routing-policy.ts";
import { startWindowsHotkeyHelper } from "./hotkey-helper.ts";
import { recordTelemetry, resolvePluginDataDir } from "./telemetry.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = __dirname;
const PLUGIN_ROOT = path.resolve(DIST_DIR, "..");

function parseCliDataDir(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--data-dir=")) {
      return arg.slice("--data-dir=".length);
    }
    if (arg === "--data-dir" && argv[i + 1]) {
      return argv[i + 1];
    }
  }
  return undefined;
}

const CLI_DATA_DIR = parseCliDataDir(process.argv.slice(2));

function readAppHtml(filename: string): string {
  const full = path.join(DIST_DIR, filename);
  if (!fs.existsSync(full)) {
    throw new Error(`Missing built UI bundle: ${full}. Run npm run build first.`);
  }
  return fs.readFileSync(full, "utf8");
}

const server = new McpServer({
  name: "antigravity-action-launchpad",
  version: "1.2.0",
});

registerAppResource(
  server,
  "Action Launchpad UI",
  "ui://antigravity-action-launchpad/actions.html",
  { _meta: { ui: { prefersBorder: false } } },
  async () => ({
    contents: [
      {
        uri: "ui://antigravity-action-launchpad/actions.html",
        mimeType: RESOURCE_MIME_TYPE,
        text: readAppHtml("actions.html"),
      },
    ],
  })
);

function cleanText(value?: string): string {
  return value ? value.replace(/\s+/g, " ").trim() : "";
}

const CJK_RE = /[\u3400-\u9FFF\uF900-\uFAFF]/;
const KANA_RE = /[\u3040-\u30FF]/;
const SKILL_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,32}$/;
const DISMISS_TOKEN_RE = /^[a-f0-9]{24}$/i;

type ActionTone = "primary" | "neutral" | "ghost" | "danger";

const ACTION_TONE_ALIASES = new Map<string, ActionTone>([
  ["primary", "primary"],
  ["neutral", "neutral"],
  ["ghost", "ghost"],
  ["danger", "danger"],
  ["secondary", "neutral"],
  ["default", "neutral"],
  ["muted", "neutral"],
  ["subtle", "ghost"],
  ["destructive", "danger"],
  ["warning", "danger"],
]);

// Server-side tolerance for non-canonical tone strings (and null/blank omission sentinels)
// that reach the MCP server, while keeping the advertised JSON Schema strictly canonical.
function coerceActionTone(raw: unknown): unknown {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") return raw;
  const key = raw.trim().toLowerCase();
  if (!key) return undefined;
  return ACTION_TONE_ALIASES.get(key) ?? "neutral";
}

const ActionToneSchema = z.preprocess(
  coerceActionTone,
  z.enum(["primary", "neutral", "ghost", "danger"]).optional()
);

function isChineseText(
  heading: string,
  actions: Array<{ label?: string; sublabel?: string }>
): boolean {
  const sample = `${heading} ${actions.map((a) => `${a.label ?? ""} ${a.sublabel ?? ""}`).join(" ")}`;
  return CJK_RE.test(sample) && !KANA_RE.test(sample);
}

function closingLineForPayload(
  mode: "pills" | "approval",
  isZh: boolean
): string {
  if (mode === "approval") {
    return isZh ? "请直接点选上方确认或取消。" : "Confirm or cancel using the options above.";
  }
  return isZh ? "如需继续，请直接点选上方选项。" : "Pick an option above to continue.";
}

function normalizeAction(
  a: {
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
  },
  isZh: boolean
) {
  const {
    skill: rawSkillInput,
    badge: rawBadgeInput,
    sublabel: rawSubInput,
    hint: rawHintInput,
    why: rawWhyInput,
    ...rest
  } = a;
  const label = cleanText(a.label) || a.id;
  const rawSub = cleanText(rawSubInput);
  const why = cleanText(rawWhyInput);
  const hint = cleanText(rawHintInput);
  const rawSkill = cleanText(rawSkillInput);
  const skill = rawSkill && SKILL_SLUG_RE.test(rawSkill) ? rawSkill : undefined;
  const rawBadge = cleanText(rawBadgeInput);
  const badge = rawBadge
    ? rawBadge
    : skill
      ? isZh
        ? `技能 · ${skill}`
        : `Skill · ${skill}`
      : "";
  const sublabel =
    rawSub &&
    rawSub.toLowerCase() !== label.toLowerCase() &&
    rawSub.toLowerCase() !== why.toLowerCase()
      ? rawSub
      : undefined;

  return {
    ...rest,
    label,
    ...(skill ? { skill } : {}),
    ...(sublabel ? { sublabel } : {}),
    ...(badge ? { badge } : {}),
    ...(hint ? { hint } : {}),
    ...(why ? { why } : {}),
  };
}

function normalizeChoice(c: {
  id: string;
  label: string;
  multiple?: boolean;
  required?: boolean;
  options: Array<{ value: string; label: string }>;
  selected?: string[];
}) {
  const seen = new Set<string>();
  const options: Array<{ value: string; label: string }> = [];
  for (const opt of c.options ?? []) {
    const value = cleanText(opt.value);
    const label = cleanText(opt.label) || value;
    if (!value || seen.has(value)) continue;
    seen.add(value);
    options.push({ value, label });
  }
  if (options.length === 0) return null;

  const valid = new Set(options.map((o) => o.value));
  const rawSel = (c.selected ?? []).map(cleanText).filter((v) => valid.has(v));
  const dedupSel = Array.from(new Set(rawSel));
  const multiple = Boolean(c.multiple);
  const selected = multiple ? dedupSel : dedupSel.slice(0, 1);

  return {
    id: cleanText(c.id) || c.id,
    label: cleanText(c.label) || c.id,
    multiple,
    required: Boolean(c.required),
    options,
    selected,
  };
}

function normalizeInput(i: {
  id: string;
  label: string;
  placeholder?: string;
  value?: string;
  required?: boolean;
  maxLength?: number;
}) {
  const id = cleanText(i.id) || i.id;
  const label = cleanText(i.label) || id;
  const maxLength = Math.min(500, Math.max(1, Math.round(i.maxLength ?? 200)));
  const placeholder = cleanText(i.placeholder);
  const rawVal = cleanText(i.value);
  const value = rawVal ? rawVal.slice(0, maxLength) : "";
  return {
    id,
    label,
    ...(placeholder ? { placeholder } : {}),
    ...(value ? { value } : {}),
    required: Boolean(i.required),
    maxLength,
  };
}

registerAppTool(
  server,
  "deck_actions",
  {
    title: "Action Launchpad",
    description:
      "Render an inline Action Launchpad card at the BOTTOM of your response (1-3 tactical rows + optional ghost exit + automatic code-routed Loop/Swarm strip). Match the user's conversation language across all fields. ALWAYS pass `taskState` (`remaining`: done|trivial|blocked|single|multi_step, `parallel`: none|independent|multi_wave, and `goalSeed` when multi_step or parallel != none) describing FUTURE remaining work (not past edits): the server deterministically synthesizes 1-click `autonomous-loop`, `Swarm (T2_swarm)`, or combined orchestration pills with a 3-field Stage 0 seed, protected-repo local-only boundary, and 3-turn cooldown — do NOT hand-author 7-field Contract Drafts or passive above-card `/swarm` prose. For tactical `actions[]`, provide crisp `label`, concise `sublabel`, `hint`, and `why`; attach 0-1 high-fit tactical `<skills>` slug via `skill` (leave `badge` unset) and name it naturally in `prompt` (never bare slash commands). Hard gates: 0 skills on routine L0; never suggest `ship` with unresolved conflicts or unverified edits; never suggest external third-party/paid API skills in restricted or privacy-protected repos; never call native `swarm` unprompted outside explicit `/swarm`, an active swarm, or a user-clicked `autonomous-loop` `T2_swarm` wave. When lazy-loaded, call via `call_mcp_tool` (`ServerName`: registered `*_deck` server, `ToolName`: `deck_actions`). PLACEMENT: emit your ENTIRE visible answer AND `call_mcp_tool(..., deck_actions)` in the SAME response; after it returns, reply with ONLY the verbatim closing line from the tool result.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      mode: z
        .enum(["pills", "approval"])
        .optional()
        .describe("pills (default) for clickable next-action suggestions, or approval for a Propose-Then-Apply gate."),
      heading: z.string().optional().describe("Concise action bar title."),
      summary: z.string().optional().describe("Short context or blast-radius summary."),
      risk: z.enum(["low", "medium", "high"]).optional().describe("Risk badge for approval mode."),
      targets: z.array(z.string()).optional().describe("Affected files, services, or targets (for approval mode)."),
      taskState: z
        .object({
          remaining: z
            .enum(["done", "trivial", "blocked", "single", "multi_step", "unknown"])
            .optional()
            .describe("Future remaining work: done (finished), trivial (L0), blocked (waiting human/decision), single (1 substantive step), multi_step (>=2 substantive automatable steps/phases)."),
          parallel: z
            .enum(["none", "independent", "multi_wave", "unknown"])
            .optional()
            .describe("Future concurrency: none, independent (>=2 concurrent workstreams), or multi_wave (cross-role/dependent waves needing Swarm board)."),
          goalSeed: z
            .string()
            .max(120)
            .optional()
            .describe("One concise phrase (<=60 chars) describing the remaining objective when multi_step or parallel != none."),
          activeOrchestration: z
            .enum(["none", "loop", "swarm"])
            .optional()
            .describe("Set to loop or swarm if one is already actively running in this conversation."),
          dismissGoal: z
            .boolean()
            .optional()
            .describe("Set true if the user explicitly asked not to suggest loop/swarm for this objective."),
        })
        .optional()
        .describe("Lightweight semantic classification of future remaining work so the server deterministically routes autonomous-loop / Swarm handoff and cooldown."),
      toggles: z
        .array(
          z.object({
            id: z.string(),
            label: z.string(),
            checked: z.boolean().optional(),
          })
        )
        .optional()
        .describe("Optional parameter checkboxes attached to primary actions (or actions with appliesToggles: true)."),
      choices: z
        .array(
          z.object({
            id: z.string(),
            label: z
              .string()
              .describe("Short group label shown beside the chips (e.g. 'Target', 'Scope', 'Format')."),
            multiple: z
              .boolean()
              .optional()
              .describe("False (default) for mutually exclusive segmented choice; true for multi-select chips."),
            required: z
              .boolean()
              .optional()
              .describe("When true, blocks param-attached actions until at least one option is selected."),
            options: z
              .array(
                z.object({
                  value: z.string().describe("Stable option value."),
                  label: z.string().describe("Concise chip label."),
                })
              )
              .min(1),
            selected: z
              .array(z.string())
              .optional()
              .describe("Initially selected option value(s). For single-select, the first valid value is used."),
          })
        )
        .optional()
        .describe(
          "Optional A2UI-inspired ChoicePicker chip groups attached to primary actions (or actions with appliesToggles: true)."
        ),
      inputs: z
        .array(
          z.object({
            id: z.string(),
            label: z
              .string()
              .describe("Short label shown beside the text field (e.g. 'Branch', 'Commit note', 'Tag')."),
            placeholder: z.string().optional().describe("Concise placeholder shown when empty."),
            value: z.string().optional().describe("Optional initial default value."),
            required: z
              .boolean()
              .optional()
              .describe("When true, blocks param-attached actions until non-empty text is entered."),
            maxLength: z
              .number()
              .int()
              .min(1)
              .max(500)
              .optional()
              .describe("Optional character limit (default 200)."),
          })
        )
        .optional()
        .describe(
          "Optional lightweight A2UI-inspired short text fields (1-2 max). Never use for passwords or secrets."
        ),
      allowCustom: z
        .boolean()
        .optional()
        .describe(
          "Show the built-in Codex-style inline custom reply row at the bottom of the list (default true)."
        ),
      customPlaceholder: z
        .string()
        .optional()
        .describe("Optional placeholder override for the built-in inline custom reply input."),
      actions: z
        .array(
          z.object({
            id: z.string(),
            label: z
              .string()
              .describe("Crisp, non-abbreviated action title shown on the flush command row (3-5 words)."),
            sublabel: z
              .string()
              .optional()
              .describe("Short muted inline scope cue (3-6 words) shown beside the title."),
            badge: z
              .string()
              .optional()
              .describe("Optional short trust/context tag (e.g. 'Read-only', 'Dry-run')."),
            skill: z
              .string()
              .optional()
              .describe("Optional exact installed skill slug from <skills> (auto-derives localized skill badge when badge is omitted)."),
            prompt: z.string().describe("Exact follow-up message sent when the user clicks this option."),
            tone: ActionToneSchema,
            hint: z
              .string()
              .optional()
              .describe("What choosing this option will do, change, or verify (1 concise sentence)."),
            why: z
              .string()
              .optional()
              .describe("Why you would pick this option right now — benefit, tradeoff, or best-fit situation."),
            spawnNew: z.boolean().optional(),
            appliesToggles: z.boolean().optional(),
            requireToggles: z.boolean().optional(),
          })
        )
        .optional()
        .describe("Clickable tactical actions (1-3 primary/neutral/danger rows + optional tone:'ghost' header exit)."),
    },
    _meta: {
      ui: { resourceUri: "ui://antigravity-action-launchpad/actions.html" },
    },
  },
  async (args) => {
    const t0 = performance.now();
    const mode = args.mode ?? "pills";
    const heading = cleanText(args.heading) || (mode === "approval" ? "Confirm Execution" : "Next Actions");
    const rawActions =
      args.actions && args.actions.length > 0
        ? args.actions
        : [
            {
              id: "run",
              label: "Proceed with recommended step",
              sublabel: "Apply the proposed move now",
              prompt: "go",
              tone: "primary" as const,
              hint: "Continue with the recommended next step immediately.",
              why: "Fastest path when the proposed direction already matches what you want.",
            },
            {
              id: "plan",
              label: "Review plan first",
              sublabel: "Inspect steps before editing files",
              prompt:
                "Draft a concise step-by-step plan with scope, tradeoffs, and verification before editing any files.",
              tone: "neutral" as const,
              hint: "Draft a step-by-step plan for review before making any changes.",
              why: "Best if you want to inspect tradeoffs and scope before any files are touched.",
            },
          ];
    const isZh = isChineseText(heading, rawActions);
    const actions = rawActions.map((a) => normalizeAction(a, isZh));
    const choices = (args.choices ?? [])
      .map(normalizeChoice)
      .filter((c): c is NonNullable<typeof c> => c !== null);
    const inputs = (args.inputs ?? []).map(normalizeInput);

    // Deterministic code-owned routing policy + NTFS-locked cooldown + sanitized telemetry (fail-open)
    const dataDir = resolvePluginDataDir(process.env, CLI_DATA_DIR);
    const correlationKey = computeCallCorrelationKey({
      heading: args.heading,
      actions: args.actions,
      taskState: args.taskState,
    });
    const sessionContext = loadSessionContext(dataDir, process.cwd(), Date.now(), correlationKey);
    const killSwitch = process.env.ACTION_LAUNCHPAD_DISABLE_ORCHESTRATION === "1";

    const { evaluation } = evaluateOrchestrationWithPersistence({
      dataDir,
      mode,
      taskState: args.taskState,
      actions,
      sessionContext,
      isZh,
      killSwitch,
    });

    const finalActions = evaluation.filteredActions;
    const orchestration: OrchestrationSuggestion | null = evaluation.suggestion;
    const latencyMs = performance.now() - t0;

    recordTelemetry(
      {
        event: "deck_call",
        sessionHash: sessionContext?.sessionHash ?? "standalone",
        mode,
        hasTaskState: evaluation.hasTaskState,
        remaining: evaluation.remaining,
        parallel: evaluation.parallel,
        userTurns: sessionContext ? sessionContext.userTurns : null,
        protectedRepo: Boolean(sessionContext?.protectedRepo),
        rawEligibleLoop: evaluation.rawEligibleLoop,
        rawEligibleSwarm: evaluation.rawEligibleSwarm,
        decision: evaluation.decision,
        suppressedReason: evaluation.suppressedReason,
        returnedOrchestration: Boolean(orchestration),
        latencyMs,
        goalFingerprint: evaluation.goalFingerprint,
      },
      { cliDataDir: CLI_DATA_DIR }
    );

    const payload = {
      mode,
      heading,
      summary: cleanText(args.summary),
      risk: args.risk ?? "medium",
      targets: (args.targets ?? []).map(cleanText).filter(Boolean),
      toggles: (args.toggles ?? []).map((t) => ({ ...t, label: cleanText(t.label) || t.id })),
      choices,
      inputs,
      allowCustom: args.allowCustom !== false,
      ...(cleanText(args.customPlaceholder) ? { customPlaceholder: cleanText(args.customPlaceholder) } : {}),
      actions: finalActions,
      ...(orchestration ? { orchestration } : {}),
    };
    const closingLine = closingLineForPayload(mode, isZh);
    const labelSummary = [
      ...finalActions.map((a) => a.label),
      ...(orchestration ? [orchestration.label] : []),
    ].join(" | ");
    const text = hostSupportsUi()
      ? `Rendered inline Action Launchpad (${mode}): ${labelSummary}. Reply now with only this visible line (no summary repeat): ${closingLine}`
      : formatPlainTextFallback(payload, isZh);
    return {
      content: [
        {
          type: "text",
          text,
        },
      ],
      structuredContent: payload,
    };
  }
);

// App-only silent dismissal tool (invisible to the model; called by the card UI via app.callServerTool)
registerAppTool(
  server,
  "deck_dismiss_orchestration",
  {
    title: "Dismiss Orchestration Suggestion",
    description:
      "Persist explicit user dismissal for the current objective's loop/swarm orchestration suggestion without posting a chat turn.",
    inputSchema: {
      sessionHash: z.string().regex(SAFE_ID_RE),
      goalFingerprint: z.string().regex(SAFE_ID_RE),
      dismissToken: z.string().regex(DISMISS_TOKEN_RE),
    },
    _meta: {
      ui: { visibility: ["app"] },
    },
  },
  async (args) => {
    const dataDir = resolvePluginDataDir(process.env, CLI_DATA_DIR);
    const res = dismissGoalInLedger(dataDir, args.sessionHash, args.goalFingerprint, {
      dismissToken: args.dismissToken,
      requireToken: true,
      requireExistingEntry: true,
    });
    if (res.ok) {
      recordTelemetry(
        {
          event: "orchestration_dismissed",
          sessionHash: args.sessionHash,
          goalFingerprint: args.goalFingerprint,
        },
        { cliDataDir: CLI_DATA_DIR }
      );
    }
    return {
      content: [{ type: "text", text: res.ok ? "dismissed" : `rejected:${res.reason ?? "unknown"}` }],
      structuredContent: { ok: res.ok, ...(res.reason ? { reason: res.reason } : {}) },
    };
  }
);

function hostSupportsUi(): boolean {
  const uiCap = getUiCapability(server.server.getClientCapabilities());
  if (!uiCap) return false;
  return !uiCap.mimeTypes || uiCap.mimeTypes.includes(RESOURCE_MIME_TYPE);
}

function formatPlainTextFallback(
  payload: {
    mode: "pills" | "approval";
    heading: string;
    summary: string;
    risk: "low" | "medium" | "high";
    targets: string[];
    toggles: Array<{ id: string; label: string; checked?: boolean }>;
    choices: Array<{
      id: string;
      label: string;
      multiple: boolean;
      required: boolean;
      options: Array<{ value: string; label: string }>;
      selected: string[];
    }>;
    inputs: Array<{
      id: string;
      label: string;
      placeholder?: string;
      value?: string;
      required: boolean;
      maxLength: number;
    }>;
    actions: Array<{
      id: string;
      label: string;
      sublabel?: string;
      badge?: string;
      skill?: string;
      prompt: string;
      tone?: "primary" | "neutral" | "ghost" | "danger";
      hint?: string;
      why?: string;
    }>;
    orchestration?: OrchestrationSuggestion;
  },
  isZh: boolean
): string {
  const lines: string[] = [
    "Action Launchpad (plain-text fallback — host does not advertise io.modelcontextprotocol/ui)",
  ];
  const header =
    payload.mode === "approval"
      ? `${payload.heading} [${payload.risk.toUpperCase()} RISK]`
      : payload.heading;
  lines.push(header);
  if (payload.summary) lines.push(payload.summary);
  if (payload.targets.length > 0) lines.push(`Targets: ${payload.targets.join(", ")}`);

  const active = payload.actions.filter((a) => a.tone !== "ghost");
  const ghosts = payload.actions.filter((a) => a.tone === "ghost");

  if (active.length > 0) {
    lines.push("");
    active.forEach((a, idx) => {
      const tags: string[] = [];
      if (a.tone === "primary") tags.push("Recommended");
      if (a.tone === "danger") tags.push("Danger — confirm before running");
      if (a.badge) tags.push(a.badge);
      if (a.skill) {
        const skillLower = a.skill.toLowerCase();
        const skillTags = new Set([
          skillLower,
          `skill · ${skillLower}`,
          `技能 · ${skillLower}`,
        ]);
        const alreadyVisible = [a.badge, a.sublabel].some(
          (value) => value && skillTags.has(value.trim().toLowerCase())
        );
        if (!alreadyVisible) {
          tags.push(isZh ? `技能 · ${a.skill}` : `Skill · ${a.skill}`);
        }
      }
      const sub = a.sublabel ? ` — ${a.sublabel}` : "";
      const tagStr = tags.length > 0 ? ` [${tags.join(" | ")}]` : "";
      lines.push(`${idx + 1}. ${a.label}${sub}${tagStr}`);
      if (a.why) lines.push(`   Why: ${a.why}`);
      if (a.hint) lines.push(`   What: ${a.hint}`);
    });
  }

  if (payload.orchestration) {
    const o = payload.orchestration;
    lines.push("");
    lines.push(`Orchestration: ${o.label} — ${o.sublabel} [${o.badge}]`);
    lines.push(`   Why: ${o.why}`);
    lines.push(`   What: ${o.hint}`);
    lines.push(`   Boundary: ${o.disclosure}`);
    if (o.copyCommand) {
      lines.push(`   Direct command: ${o.copyCommand}`);
    }
  }

  for (const g of ghosts) {
    const desc = g.hint || g.why || g.sublabel;
    lines.push(desc ? `- ${g.label}: ${desc}` : `- ${g.label}`);
  }

  const params: string[] = [];
  for (const c of payload.choices) {
    const sel = new Set(c.selected);
    const meta = [c.multiple ? "multi" : "single", c.required ? "required" : ""].filter(Boolean).join(", ");
    const opts = c.options.map((o) => (sel.has(o.value) ? `${o.label} (selected)` : o.label)).join(" | ");
    params.push(`- ${c.label} (${meta}): ${opts}`);
  }
  for (const i of payload.inputs) {
    const req = i.required ? " (required)" : "";
    const val = i.value ? `"${i.value}"` : i.placeholder ? `(placeholder: "${i.placeholder}")` : "(empty)";
    params.push(`- ${i.label}${req}: ${val}`);
  }
  for (const t of payload.toggles) {
    params.push(`- [${t.checked ? "x" : " "}] ${t.label}`);
  }
  if (params.length > 0) {
    lines.push("", "Parameters:", ...params);
  }

  lines.push(
    "",
    'Note: Because this host does not mount ui:// iframes, share the numbered options concisely in your reply so the user can reply with a number (e.g. "1") or "go".'
  );
  return lines.join("\n");
}

const transport = new StdioServerTransport();
await server.connect(transport);

const hotkeyDataDir = resolvePluginDataDir(process.env, CLI_DATA_DIR);
const hotkeyHelper = startWindowsHotkeyHelper({
  pluginRoot: PLUGIN_ROOT,
  dataDir: hotkeyDataDir,
});
const stopHotkey = () => hotkeyHelper.stop();
const prevOnClose = transport.onclose;
transport.onclose = () => {
  stopHotkey();
  prevOnClose?.();
};
process.once("exit", stopHotkey);
