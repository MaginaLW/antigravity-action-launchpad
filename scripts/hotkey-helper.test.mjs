import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  resolveHotkeyScriptPath,
  shouldStartWindowsHotkeyHelper,
  startWindowsHotkeyHelper,
} from "../src/hotkey-helper.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function hasPythonw() {
  if (process.platform !== "win32") return false;
  const res = spawnSync("where.exe", ["pythonw.exe"], { stdio: "ignore", windowsHide: true });
  return res.status === 0;
}

describe("Windows hotkey-helper lifecycle integration", () => {
  it("1. enforces platform, env disable, dataDir, and script gates cleanly", () => {
    const scriptPath = resolveHotkeyScriptPath(ROOT);
    assert.ok(scriptPath && fs.existsSync(scriptPath), "bundled hotkey script must exist");

    assert.deepEqual(
      shouldStartWindowsHotkeyHelper({
        platform: "linux",
        env: {},
        dataDir: "/tmp/x",
        scriptPath,
      }),
      { enabled: false, reason: "non_win32" }
    );

    assert.deepEqual(
      shouldStartWindowsHotkeyHelper({
        platform: "win32",
        env: { ACTION_LAUNCHPAD_DISABLE_HOTKEY: "1" },
        dataDir: "C:\\tmp\\x",
        scriptPath,
      }),
      { enabled: false, reason: "disabled_by_env" }
    );

    assert.deepEqual(
      shouldStartWindowsHotkeyHelper({
        platform: "win32",
        env: {},
        dataDir: null,
        scriptPath,
      }),
      { enabled: false, reason: "no_data_dir" }
    );

    assert.deepEqual(
      shouldStartWindowsHotkeyHelper({
        platform: "win32",
        env: {},
        dataDir: "C:\\tmp\\x",
        scriptPath: path.join(ROOT, "scripts", "does-not-exist.py"),
      }),
      { enabled: false, reason: "script_missing" }
    );

    assert.deepEqual(
      shouldStartWindowsHotkeyHelper({
        platform: "win32",
        env: {},
        dataDir: "C:\\tmp\\x",
        scriptPath,
      }),
      { enabled: true, reason: "ok" }
    );
  });

  it("2. spawns hidden pythonw daemon bound to stdin EOF and cleans up on stop() (Windows)", async (t) => {
    if (!hasPythonw()) {
      t.skip("requires Windows with pythonw.exe on PATH");
      return;
    }

    const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "al-hotkey-helper-"));
    try {
      const handle = startWindowsHotkeyHelper({
        pluginRoot: ROOT,
        dataDir: tmpData,
        env: { ...process.env, ACTION_LAUNCHPAD_DISABLE_HOTKEY: "0" },
        targetProcess: "NonExistentDummy999.exe",
        exitWhenTargetGoneSec: 30,
      });
      assert.equal(handle.started, true);
      assert.ok(handle.child && handle.stateDir);

      const statePath = path.join(handle.stateDir, "state.json");
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !fs.existsSync(statePath)) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(fs.existsSync(statePath), "daemon must write hotkey/state.json");

      const exitPromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out waiting for stdin-EOF exit")), 4000);
        handle.child.once("exit", (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });

      handle.stop();
      const exitCode = await exitPromise;
      assert.equal(exitCode, 0);
      assert.equal(fs.existsSync(statePath), false, "state.json must be cleaned on exit");

      const logText = fs.readFileSync(path.join(handle.stateDir, "hotkey.log"), "utf8");
      assert.ok(logText.includes("stdin pipe closed"), logText);
      assert.ok(logText.includes("stopped pid="), logText);
    } finally {
      fs.rmSync(tmpData, { recursive: true, force: true });
    }
  });

  it("3. survives missing pythonw executable non-fatally without throwing or polluting stdout", async () => {
    const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "al-hotkey-missing-"));
    const errors = [];
    const origErr = console.error;
    console.error = (...a) => errors.push(a.join(" "));
    try {
      const handle = startWindowsHotkeyHelper({
        pluginRoot: ROOT,
        dataDir: tmpData,
        platform: "win32",
        env: { ...process.env, ACTION_LAUNCHPAD_DISABLE_HOTKEY: "0" },
        pythonwExecutable: "definitely-nonexistent-pythonw-binary-9999.exe",
      });
      await new Promise((r) => setTimeout(r, 150));
      handle.stop();
      assert.ok(
        !handle.started || errors.some((line) => line.includes("[hotkey-helper] spawn failed:")),
        `Expected non-fatal spawn failure diagnostic, got started=${handle.started}, errors=${JSON.stringify(errors)}`
      );
    } finally {
      console.error = origErr;
      fs.rmSync(tmpData, { recursive: true, force: true });
    }
  });
});
