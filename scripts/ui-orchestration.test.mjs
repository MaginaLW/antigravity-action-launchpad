import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

describe("ui-orchestration bundle & source-level behavioral guards", () => {
  const htmlPath = path.join(ROOT, "dist", "actions.html");
  const html = fs.readFileSync(htmlPath, "utf8");
  const actionsSrc = fs.readFileSync(path.join(ROOT, "src", "ui", "actions.ts"), "utf8");

  it("1. renders dedicated orchestration strip CSS, ARIA disclosure, and markup outside +N more overflow", () => {
    for (const token of [
      ".al-orch-strip",
      ".al-orch-btn",
      ".al-orch-tool",
      ".al-orch-dismiss",
      ".al-orch-inline",
      "al-orch-strip",
      "al-orch-btn",
      "al-orch-copy",
      "al-orch-dismiss",
      "al-desc-orch",
      "aria-describedby",
      "data-orch-kind",
      "data-orch-copy",
      "al-unfocused",
    ]) {
      assert.ok(
        html.includes(token),
        `Expected built actions.html to contain ${token}`
      );
    }
    assert.ok(actionsSrc.includes("syncCardFocusClass"));
    assert.ok(actionsSrc.includes("Alt+L"));
  });

  it("2. enforces M7 keyboard, double-click copy, approval defense-in-depth, focus restore, and rollback guards", () => {
    // Double-click copy guard: uses copyFeedbackTimers + constant defaultOrchCopyLabel + orchCopySeq
    assert.ok(actionsSrc.includes('copyFeedbackTimers.get("__orch_copy__")'));
    assert.ok(actionsSrc.includes("const defaultOrchCopyLabel"));
    assert.ok(actionsSrc.includes("if (seq !== orchCopySeq || gen !== resultGeneration"));

    // Approval defense-in-depth on both render and L shortcut
    assert.ok(actionsSrc.includes("!isApproval && !dispatched && !orchestrationDismissed && payload.orchestration"));
    assert.ok(actionsSrc.includes('payload.mode !== "approval"'));

    // L shortcut guards: repeat, isComposing, shiftKey, text-input-only exclusion (R2-BUG6: buttons/links do NOT block L)
    assert.ok(actionsSrc.includes("!e.defaultPrevented"));
    assert.ok(actionsSrc.includes("!e.repeat"));
    assert.ok(actionsSrc.includes("!e.isComposing"));
    assert.ok(actionsSrc.includes('e.target.closest(\'input, textarea, select, [contenteditable], [role="textbox"]\')'));
    assert.ok(!actionsSrc.includes('input, textarea, select, button, a'));

    // Dismiss: busy guard, focus restoration, dismissToken, rollback on failure + R2-BUG6 dispatched/busy rollback guard
    assert.ok(actionsSrc.includes("if (busy || orchestrationDismissed) return;"));
    assert.ok(actionsSrc.includes('pendingFocusSelector = ".al-row[data-action], .al-card"'));
    assert.ok(actionsSrc.includes("dismissToken: orch.dismissToken"));
    assert.ok(actionsSrc.includes("res?.structuredContent?.ok === false"));
    assert.ok(actionsSrc.includes("if (gen !== resultGeneration || dispatched || busy) return;"));

    // ArrowUp/Down includes #al-orch-btn
    assert.ok(actionsSrc.includes("#al-orch-btn:not(:disabled)"));

    // Stale resultGeneration guard on handleOrchestrationDispatch & handleAction
    assert.ok((actionsSrc.match(/if \(gen !== resultGeneration\) return;/g) ?? []).length >= 5);
  });

  it("3. wires app-only silent dismissal tool and stays well under 10 MiB resource cap", () => {
    assert.ok(html.includes("deck_dismiss_orchestration"));
    assert.ok(html.includes("callServerTool"));
    assert.ok(html.includes("Boundary"));
    assert.ok(
      html.includes("边界") || /\\u8fb9\\u754c/i.test(html),
      "Expected Chinese Boundary disclosure label in built bundle"
    );
    const bytes = Buffer.byteLength(html, "utf8");
    assert.ok(bytes > 50_000 && bytes < 2 * 1024 * 1024, `Unexpected HTML size: ${bytes}`);
  });
});
