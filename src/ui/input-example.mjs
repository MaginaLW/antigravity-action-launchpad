const EXAMPLE_PREFIX_RE =
  /^(?:(?:例如|比如|譬如|示例|样例)(?:[ \t]*[:：][ \t]*|[ \t]+)|如[ \t]*[:：][ \t]*|e\.g\.(?:[ \t]*[,:：][ \t]*|[ \t]+)|eg(?:\.(?:[ \t]*[,:：][ \t]*|[ \t]+)|[ \t]*[:：][ \t]*)|for[ \t]+example(?:[ \t]*[,:：][ \t]*|[ \t]+)|example[ \t]*[:：][ \t]*)/i;

const QUOTE_PAIRS = [
  ['"', '"'],
  ["'", "'"],
  ["“", "”"],
  ["「", "」"],
  ["`", "`"],
];

function stripMatchingOuterQuotes(text) {
  let out = text.trim();
  for (const [open, close] of QUOTE_PAIRS) {
    if (out.length >= 2 && out.startsWith(open) && out.endsWith(close)) {
      const inner = out.slice(1, -1);
      if (!inner.includes(close)) {
        out = inner.trim();
        break;
      }
    }
  }
  return out;
}

function stripExamplePrefix(text) {
  const m = EXAMPLE_PREFIX_RE.exec(text);
  if (!m) return "";
  return stripMatchingOuterQuotes(text.slice(m[0].length));
}

function extractTrailingParenContent(text) {
  const last = text[text.length - 1];
  let openChar = "";
  let closeChar = "";
  if (last === ")") {
    openChar = "(";
    closeChar = ")";
  } else if (last === "）") {
    openChar = "（";
    closeChar = "）";
  } else {
    return "";
  }

  let depth = 0;
  for (let i = text.length - 1; i >= 0; i -= 1) {
    const ch = text[i];
    if (ch === closeChar) {
      depth += 1;
    } else if (ch === openChar) {
      depth -= 1;
      if (depth === 0) {
        return text.slice(i + 1, text.length - 1).trim();
      }
    }
  }
  return "";
}

function clampUtf16Safe(text, maxLength) {
  const limit = Math.max(0, Math.floor(maxLength));
  if (limit === 0) return "";
  let out = text.slice(0, limit);
  if (/[\uD800-\uDBFF]$/.test(out)) {
    out = out.slice(0, -1);
  }
  return out;
}

/**
 * Extracts a fillable/copyable example value from an input placeholder such as
 * "例如：排查报错" or "Branch name (e.g. feat/new-ui)".
 * Returns "" for ordinary instructional placeholders so standard Tab navigation stays untouched.
 *
 * @param {unknown} placeholder
 * @param {number | undefined} maxLength
 * @returns {string}
 */
export function extractPlaceholderExample(placeholder, maxLength) {
  if (typeof placeholder !== "string") return "";
  const trimmed = placeholder.replace(/[\r\n]+/g, " ").trim();
  if (!trimmed) return "";

  let extracted = stripExamplePrefix(trimmed);
  if (!extracted) {
    const parenContent = extractTrailingParenContent(trimmed);
    if (parenContent) {
      extracted = stripExamplePrefix(parenContent);
    }
  }
  if (!extracted) return "";

  if (typeof maxLength === "number" && Number.isFinite(maxLength)) {
    return clampUtf16Safe(extracted, maxLength);
  }
  return extracted;
}
