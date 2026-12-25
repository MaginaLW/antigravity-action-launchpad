import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractPlaceholderExample } from "../src/ui/input-example.mjs";

describe("extractPlaceholderExample", () => {
  it("extracts Chinese example prefixes cleanly", () => {
    assert.equal(
      extractPlaceholderExample("例如：排查网格校验报错并补回归测试"),
      "排查网格校验报错并补回归测试"
    );
    assert.equal(extractPlaceholderExample("例如: feat/new-ui"), "feat/new-ui");
    assert.equal(extractPlaceholderExample("例如 排查报错"), "排查报错");
    assert.equal(extractPlaceholderExample("比如：v1.2.0"), "v1.2.0");
    assert.equal(extractPlaceholderExample("譬如：main"), "main");
    assert.equal(extractPlaceholderExample("如：api-server"), "api-server");
    assert.equal(extractPlaceholderExample("示例：补齐单元测试"), "补齐单元测试");
    assert.equal(extractPlaceholderExample("样例：demo-branch"), "demo-branch");
  });

  it("extracts English example prefixes cleanly", () => {
    assert.equal(extractPlaceholderExample("e.g. feat/new-ui"), "feat/new-ui");
    assert.equal(extractPlaceholderExample("e.g., feat/new-ui"), "feat/new-ui");
    assert.equal(extractPlaceholderExample("e.g.: feat/new-ui"), "feat/new-ui");
    assert.equal(extractPlaceholderExample("E.G. v2.0.0"), "v2.0.0");
    assert.equal(extractPlaceholderExample("eg: feat/foo"), "feat/foo");
    assert.equal(extractPlaceholderExample("eg. feat/foo"), "feat/foo");
    assert.equal(extractPlaceholderExample("eg., feat/foo"), "feat/foo");
    assert.equal(extractPlaceholderExample("for example: feat/foo"), "feat/foo");
    assert.equal(extractPlaceholderExample("For example, feat/foo"), "feat/foo");
    assert.equal(extractPlaceholderExample("example: feat/foo"), "feat/foo");
  });

  it("extracts trailing parenthesized examples including nested parens", () => {
    assert.equal(extractPlaceholderExample("目标仓库（例如：api-server）"), "api-server");
    assert.equal(extractPlaceholderExample("Branch name (e.g. feat/new-ui)"), "feat/new-ui");
    assert.equal(extractPlaceholderExample("提交备注（如：fix(ui): align input）"), "fix(ui): align input");
    assert.equal(extractPlaceholderExample("Commit (e.g. fix(ui): align)"), "fix(ui): align");
  });

  it("unwraps matching outer quotes without mangling multi-quoted text or interior spacing", () => {
    assert.equal(extractPlaceholderExample("例如：“排查报错”"), "排查报错");
    assert.equal(extractPlaceholderExample('e.g. "feat/my-branch"'), "feat/my-branch");
    assert.equal(extractPlaceholderExample("例如：「api-server」"), "api-server");
    assert.equal(extractPlaceholderExample("例如：“A” 或 “B”"), "“A” 或 “B”");
    assert.equal(extractPlaceholderExample('Example: "foo  bar"'), "foo  bar");
  });

  it("respects maxLength clamping safely including zero and surrogate pairs", () => {
    assert.equal(extractPlaceholderExample("例如：abcdef12345", 6), "abcdef");
    assert.equal(extractPlaceholderExample("例如：abcdef", 0), "");
    assert.equal(extractPlaceholderExample("Example: 🚀abc", 1), "");
    assert.equal(extractPlaceholderExample("Example: 🚀abc", 2), "🚀");
    assert.equal(extractPlaceholderExample("Example: 🚀abc", 3), "🚀a");
  });

  it("returns empty string for non-example instructional placeholders and dotted filenames", () => {
    for (const input of [
      "",
      undefined,
      null,
      "   ",
      "请输入分支名",
      "如有需要请填写",
      "如果为空则跳过",
      "如需补充可填写（选填）",
      "Enter branch name",
      "Example branch name",
      "eggplant",
      "eg.config",
      "eg.json",
      "eg.example.com",
      "Branch (optional)",
      "Branch (e.g. feat/ui",
      "feat/my-branch",
      "例如：",
      "e.g. ",
      'Example: ""',
    ]) {
      assert.equal(extractPlaceholderExample(input), "", `Expected empty for ${JSON.stringify(input)}`);
    }
  });
});
