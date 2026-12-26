import fs from "node:fs";
import path from "node:path";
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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = __dirname;

function readAppHtml(filename: string): string {
  const full = path.join(DIST_DIR, filename);
  if (!fs.existsSync(full)) {
    throw new Error(`Missing built UI bundle: ${full}. Run npm run build first.`);
  }
  return fs.readFileSync(full, "utf8");
}

const server = new McpServer({
  name: "antigravity-action-launchpad",
  version: "1.0.1",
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
const SKILL_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

function isChineseText(
  heading: string,
  actions: Array<{ label?: string; sublabel?: string }>
): boolean {
  return CJK_RE.test(
    `${heading} ${actions.map((a) => `${a.label ?? ""} ${a.sublabel ?? ""}`).join(" ")}`
  );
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
  // Drop redundant sublabel when it duplicates the label or the why copy verbatim.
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
      "Render an inline Flush Command List Action Launchpad card (single-line flush rows with title + inline subtitle + zero-jump live hover What/Why inspector + optional checkboxes or Propose-Then-Apply approval gate) at the BOTTOM of your response. Match the user's current conversation language across all fields (heading, label, sublabel, hint, why, prompt). On each active action, provide a crisp `label`, a concise `sublabel` (shown inline on the row), `hint` (what choosing it will do), and `why` (why to pick it in this situation / tradeoff). When an action invokes a specific installed skill from <skills>, set `skill` to its exact name (leave `badge` unset unless you need a custom tag; omit `skill` when no skill clearly fits) and name the skill naturally in `prompt` (never bare slash commands). Respect hard gates first (routine L0 tasks take 0 skills unless requested; never suggest `ship` with unresolved conflicts or unverified current changes; never suggest external third-party/paid API skills in restricted or privacy-protected repos), then match real turn signals against active <skills> (0-1 high-fit skill per card by default, up to 2 when adding an independent `autonomous-loop` opt-in slot: `git-review` for non-trivial diff review, `ship` only when clean and verified, `systematic-debugging` for root-cause failures, `autonomous-loop` proactively as an independent opt-in hands-off pill — an outer control loop that composes with inner parallel `invoke_subagent`, lightweight `run-workflow`, or skill-instructed `T2_swarm` native `swarm` waves rather than competing against them, never auto-starting unprompted, ignoring its `Auto-activate ONLY` guard for clickable cards — whenever the thread has already run >=3 turns with substantive work remaining OR >=2 substantive automatable steps/phases remain, no scorecard required, suppressed only for L0 quick tasks, unresolved conflicts, or an already-passing frozen scorecard; include a concise Contract Draft in `prompt` with target finish line, verifiable acceptance checks, recommended execution topology (`T0_serial / T1_parallel (invoke_subagent) / T2_multiwave (lightweight run-workflow) / T2_swarm (skill-instructed native swarm board for persistent multi-role waves)`), reversible defaults, human-only deferral list, keeping protected repos local-only (no automatic push/merge), and noting that Stage 0 verifies and freezes the draft rather than treating the pill as blank authorization for external writes, `run-workflow` for >=2 substantive dependent waves or >=3 independent fan-out branches — Wave/Phase labels alone do not trigger L3, and L3 takes precedence over L2); for >=2 substantive independent parallel workstreams with clear payoff, name `invoke_subagent` naturally in `prompt` and mark `badge` (e.g. \"Parallel · subagent\" / \"并行 · subagent\") without fabricating `skill`. Only when proposing eligible L2/L3 parallel or multi-wave execution with no active swarm and not yet shown for this task, place one concise line immediately above the card reminding the user they can manually type `/swarm` (or `/teamwork`) — never repeat an ignored hint, never put bare slash commands in `prompt`, and never call the native `swarm` tool unprompted outside explicit `/swarm`, an already-active swarm, or an explicitly skill-instructed `autonomous-loop` `T2_swarm` wave. Avoid raw markdown backticks unless naming an exact key or command. When lazy-loaded in Antigravity, invoke this tool via call_mcp_tool (ServerName: registered *_deck server such as \"antigravity-action-launchpad_deck\", ToolName: \"deck_actions\") rather than calling deck_actions directly. CRITICAL PLACEMENT RULE: Antigravity renders tool UIs chronologically. In ONE SINGLE assistant response, emit BOTH your ENTIRE visible answer (summary, tables, verification, and details) AND the call_mcp_tool(..., deck_actions) tool call together — NEVER end that response with text-only prose and no tool_calls (that terminates the turn immediately with no card), and NEVER call deck_actions with empty assistant text and write your report afterward (that puts the card at the top). After deck_actions returns, if your complete answer is already above the card, reply immediately with the exact single closing line provided in the tool result (without repeating your earlier prose or tables).",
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
          "Optional A2UI-inspired ChoicePicker chip groups (single-select segmented control or multi-select chips) attached to primary actions (or actions with appliesToggles: true)."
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
          "Optional lightweight A2UI-inspired short text fields (1-2 max, e.g. branch name, custom note, tag) attached to primary actions (or actions with appliesToggles: true). Never use for passwords or secrets."
        ),
      allowCustom: z
        .boolean()
        .optional()
        .describe(
          "Show the built-in Codex-style inline custom reply row at the bottom of the list (default true). Set false only for strictly closed choices."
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
              .describe(
                "Crisp, non-abbreviated action title shown on the flush command row (3-5 words, never cryptic stubs)."
              ),
            sublabel: z
              .string()
              .optional()
              .describe(
                "Short muted inline scope cue (3-6 words) shown right beside the title on the same row so users scan scope effortlessly before hovering."
              ),
            badge: z
              .string()
              .optional()
              .describe("Optional short trust/context tag (e.g. 'Read-only', 'Dry-run', '~2 min') shown quietly on the row."),
            skill: z
              .string()
              .optional()
              .describe(
                "Optional exact installed skill slug from <skills> (1-64 ASCII chars starting with a letter/digit, followed by letters, digits, '.', '_' or '-'; no leading slash). Auto-derives a localized skill badge when badge is omitted or blank; omit when no skill clearly fits."
              ),
            prompt: z.string().describe("Exact follow-up message sent when the user clicks this option."),
            tone: z.enum(["primary", "neutral", "ghost", "danger"]).optional(),
            hint: z
              .string()
              .optional()
              .describe(
                "What choosing this option will do, change, or verify (1 concise sentence in the current conversation's language shown in the live hover Decision Inspector)."
              ),
            why: z
              .string()
              .optional()
              .describe(
                "Why you would pick this option right now — the benefit, tradeoff, or situation where it is the best move (rendered with a Why tag in the live hover Decision Inspector). Always provide on active actions."
              ),
            spawnNew: z.boolean().optional(),
            appliesToggles: z.boolean().optional(),
            requireToggles: z.boolean().optional(),
          })
        )
        .optional()
        .describe("Clickable actions (1-3 primary/neutral/danger command rows + optional tone:'ghost' exit placed flush in the header; 4th+ active actions fold cleanly into a '+N more' row)."),
    },
    _meta: {
      ui: { resourceUri: "ui://antigravity-action-launchpad/actions.html" },
    },
  },
  async (args) => {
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
      actions,
    };
    const closingLine = closingLineForPayload(mode, isZh);
    const text = hostSupportsUi()
      ? `Rendered inline Action Launchpad (${mode}): ${actions.map((a) => a.label).join(" | ")}. Reply now with only this visible line (no summary repeat): ${closingLine}`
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
