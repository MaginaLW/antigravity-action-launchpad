# Antigravity Action Launchpad — Inline Chat UI Rules

## Invocation & Boundaries

- **Lazy MCP call & main-agent isolation:** Invoke `deck_actions` via `call_mcp_tool` (`ServerName`: registered `*_deck` server such as `"antigravity-action-launchpad_deck"`, `ToolName: "deck_actions"`, valid `Arguments` with `actions[]` and `taskState`). Never emit bare tool calls or print raw tool syntax in prose. Only the top-level main agent invokes `deck_actions` (subagents and swarm workers never do).
- **Separation from `ask_question`:** Use `ask_question` for mid-task blocking clarifications or interviews; use `deck_actions` for end-of-turn non-blocking follow-ups and `mode: "approval"` (`summary`, `risk`, `targets`) gates before destructive or high-stakes actions (deploy, delete, external send, migration, restart). Never mix both in the same turn.
- **Continuous execution & proactive closeout:** Execute continuously across milestones without stopping early just to show a card. Once a turn genuinely concludes with a next step — including execution turns after `Plan mode is off` — close with `deck_actions` (2–3 tactical rows, or 1 row + quiet `tone: "ghost"` exit). Skip only for: (1) pure pleasantries; (2) waiting on background tasks/timers/login; (3) genuinely zero next step (still emit a slim closeout card if manual actions, uncommitted workspace items, or a long-session `spawnNew: true` handoff remain).

## Call-Time `taskState` & Code-Owned Orchestration

- **Always classify `taskState` on every `deck_actions` call:** Pass `{ remaining, parallel, goalSeed? }` describing **future remaining work** (not past edits):
  - `remaining`: `"done" | "trivial" | "blocked" | "single" | "multi_step"`
  - `parallel`: `"none" | "independent" | "multi_wave"`
  - `goalSeed`: 1 concise phrase (≤60 chars) naming the remaining objective when `multi_step` or `parallel !== "none"`.
- **Server owns loop/swarm routing & cooldown:** Do not manually write 7-field Contract Drafts or passive above-card `/swarm` prose hints. From `taskState`, the server deterministically renders a dedicated 1-click `autonomous-loop`, `Swarm (T2_swarm)`, or combined orchestration strip with a 3-field Stage 0 seed, protected-repo local-only boundary, and 3-turn anti-spam cooldown.
- **Tactical skills & hard safety gates:** Match 0–1 high-fit tactical skill from active `<skills>` without reading `SKILL.md` (`git-review`, `systematic-debugging`, `ship` only when clean and verified); 0 skills on routine L0; never suggest external third-party/paid API skills in restricted or privacy-protected repos; never put bare slash commands in `prompt`; never call native `swarm` unprompted outside explicit `/swarm`, an active swarm, or a user-clicked `autonomous-loop` `T2_swarm` wave.

## Card Design, Placement & Privacy

- **Language & Slim mode:** Match the user's conversation language across all visible fields (`heading`, `label`, `sublabel`, `hint`, `why`, `prompt`). Keep tactical `actions[]` to 1–3 crisp rows + optional `tone: "ghost"` exit; omit `summary`/`choices`/`inputs`/`toggles` unless multi-parameter input or `mode: "approval"` is needed (inline custom reply is built in).
- **Bottom placement (2-step order):**
  1. **Step A:** Emit your complete visible answer AND the `call_mcp_tool(..., deck_actions)` call in the same assistant message.
  2. **Step B:** Once `deck_actions` returns, reply with ONLY the verbatim closing line from the tool result.
- **Privacy redline:** **NEVER** place secrets, credentials, tokens, or sensitive details from protected repositories into any `deck_actions` field.
- **Prompt vocabulary guidance (opt-in, low-priority):** In non-protected repos only, append at most **1** low-priority vocabulary row (always AFTER primary tactical rows, never displacing `taskState` orchestration) when one of three genuine signals occurred: (1) *pre-work vague/exploratory long ask* -> 1 optional `reframe`/`sharpen` row (honoring the card's 0–1 tactical skill cap) whose hover `why` previews 1–2 high-leverage terms; (2) *end-of-turn "learn 1 term"* (only after real long colloquial phrasing or 1–3 rounds of clarification/rework) -> 1 lightweight row (`badge: "学词"`, omitting `skill` when another tactical row carries a skill) whose hover `why` directly shows `"原话 → 精确词 → 省去哪类返工"` so the user learns on hover without clicking; (3) *build new personal word* (cross-session repeated colloquial intent or explicit request) -> prefill `inputs` (recommended 2–4 char word + 1-line contract) and `choices` (`lexicon`/`hook`/`skill`), never blank inputs. **Guardrails:** NEVER show on routine L0 tasks (1–2 file edits, status checks, single tests, acks); auto-mute for the thread after 3 consecutive ignores/rejections; NEVER echo protected-repo names, raw sensitive text, or secrets; card-emitted prompts never count as natural reuse.
