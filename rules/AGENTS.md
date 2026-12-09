# Antigravity Action Launchpad — Inline Chat UI Rules

## Inline Action Launchpad (`*_deck` -> `deck_actions`, e.g. `antigravity-action-launchpad_deck`)

- **Top-level main agent only (strict isolation):** ONLY the top-level main agent may call `deck_actions`. Subagents and Swarm workers MUST NEVER call `deck_actions`.
- **Clear boundary with native `ask_question` (never mix in the same turn):**
  - Use Antigravity's built-in **`ask_question`** tool for mid-task clarification, multi-question interviews (e.g., `/grill-me`), and blocking decisions where structured answers are needed before continuing the current turn. Never call `deck_actions` in the same turn as `ask_question`.
  - Use **`deck_actions`** for end-of-turn non-blocking follow-up suggestions after a completed response and for Propose-Then-Apply approval gates (`mode: "approval"`) before destructive or high-stakes actions.
- **Proactive follow-up pills & mandatory high-stakes approval gates (default ON):** By default, proactively call `deck_actions` at the end of almost every completed turn that has any reasonable next step — including code edits/fixes, research/Q&A analysis, design discussions, reviews, debugging, status checks, or proposals — surfacing 2–3 high-relevance follow-up actions (even when only 1 concrete next step exists, pair it with a quiet `tone: "ghost"` exit option) so the user can continue with a single click or `1`–`3` / `Enter` instead of typing. **ALWAYS** call `deck_actions` with `mode: "approval"` (`summary`, `risk`, `targets`) *before* destructive or high-stakes actions (deploy, delete, external send, migration, restart).
- **Narrow skip list only:** Skip `deck_actions` ONLY for:
  1. Pure acknowledgments / pleasantries (e.g., "谢谢", "好的", "thanks", "ok");
  2. Interim status updates while waiting on a background task, timer, or user login;
  3. Fully concluded turns with genuinely zero meaningful next step.
- **Conversation-language adaptive copy:** Always match the user's current conversation language across all visible fields (`heading`, `label`, `sublabel`, `hint`, `why`, and `prompt`) — use concise, natural Chinese in Chinese conversations and English in English conversations.
- **Slim mode by default (compact pills):**
  - For routine follow-ups, keep the card in **Slim mode**: provide 2–3 crisp single-line action rows (`primary` / `neutral` / `danger`) plus an optional quiet `tone: "ghost"` header exit (e.g., `先到这里` / `Wrap Up`).
  - Omit `summary`, `choices`, `inputs`, and `toggles` on routine follow-up cards.
  - Enable parameter controls (`choices`, `inputs`, `toggles`) or `mode: "approval"` (`summary`, `risk`, `targets`) ONLY when multi-parameter selection or a high-risk Propose-Then-Apply approval gate is genuinely needed.
  - **Every active action MUST include concise `label`, `sublabel`, `hint` (what it does), and `why` (why pick it now / tradeoff)** — kept collapsed by default so the card matches native `ask_question` compactness, and expandable inline on demand via the header `Details` / `详情` toggle (or key `d`).
  - **Built-in custom reply row:** Every card automatically includes a Codex-style inline custom reply input at the bottom of the list (by default, including `approval` mode), so do NOT add redundant "Other / 自定义输入" action rows or extra `inputs` solely for free-text replies. In `approval` mode, free-text custom replies convey feedback or requested adjustments rather than blank authorization — any changed plan still requires fresh approval.
  - **Privacy & security redline:** NEVER place secrets, credentials, tokens, or sensitive details from protected repositories into any `deck_actions` field.
- **Bottom placement (strict 2-step order — never place the card at the top):** Antigravity renders tool UIs chronologically.
  1. **Step A (complete prose + tool call together):** Write your **ENTIRE** visible answer (explanation, tables, verification, file links) in the assistant text of the **same** turn step right before calling `deck_actions`. NEVER invoke `deck_actions` with empty assistant text and write the main reply afterward.
  2. **Step B (one short visible closing line after return):** Once `deck_actions` returns, if your complete answer is already above the card, reply with one short visible closing sentence in the conversation language pointing to the card above (e.g., "如需继续，请直接点选上方选项。" / "Pick an option above to continue.") so the turn closes cleanly and stays anchored at the bottom. It must contain visible words (never empty or whitespace-only), and do NOT repeat your earlier prose, tables, or summaries.
