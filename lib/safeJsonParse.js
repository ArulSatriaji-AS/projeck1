// Shared safe JSON parser & truncation/syntax repair utility for Gemini responses

function replaceSmartQuotesOutsideStrings(input) {
  let out = "";
  let inDouble = false;
  let doubleOpenedBySmart = false;
  let inSingle = false;
  let singleOpenedBySmart = false;
  let escaped = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inDouble) {
      if (escaped) {
        out += ch;
        escaped = false;
      } else if (ch === "\\") {
        out += ch;
        escaped = true;
      } else if (ch === '"' || (doubleOpenedBySmart && ch === "\u201D")) {
        out += '"';
        inDouble = false;
        doubleOpenedBySmart = false;
      } else {
        out += ch;
      }
      continue;
    }
    if (inSingle) {
      if (escaped) {
        out += ch;
        escaped = false;
      } else if (ch === "\\") {
        out += ch;
        escaped = true;
      } else if (ch === "'" || (singleOpenedBySmart && ch === "\u2019")) {
        out += "'";
        inSingle = false;
        singleOpenedBySmart = false;
      } else {
        out += ch;
      }
      continue;
    }

    if (ch === '"') {
      inDouble = true;
      doubleOpenedBySmart = false;
      out += ch;
    } else if (ch === "'") {
      inSingle = true;
      singleOpenedBySmart = false;
      out += ch;
    } else if (ch === "\u201C" || ch === "\u201D") {
      inDouble = true;
      doubleOpenedBySmart = true;
      out += '"';
    } else if (ch === "\u2018" || ch === "\u2019") {
      inSingle = true;
      singleOpenedBySmart = true;
      out += "'";
    } else {
      out += ch;
    }
  }
  return out;
}

export function normalizeLooseJson(raw) {
  const cleanedSmart = replaceSmartQuotesOutsideStrings(String(raw || ""));
  const startIdx = cleanedSmart.search(/[\{\[]/);
  const src = startIdx >= 0 ? cleanedSmart.slice(startIdx) : cleanedSmart;
  let out = "";
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  let lastSig = "";

  const peekNextNonWs = (fromIdx) => {
    let j = fromIdx;
    while (j < src.length) {
      const c = src[j];
      if (c === " " || c === "\t" || c === "\n" || c === "\r") {
        j++;
        continue;
      }
      if (c === "/" && src[j + 1] === "/") {
        const nl = src.indexOf("\n", j + 2);
        j = nl === -1 ? src.length : nl + 1;
        continue;
      }
      if (c === "/" && src[j + 1] === "*") {
        const endC = src.indexOf("*/", j + 2);
        j = endC === -1 ? src.length : endC + 2;
        continue;
      }
      return c;
    }
    return "";
  };

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];

    if (inDouble) {
      if (escaped) {
        out += ch;
        escaped = false;
      } else if (ch === "\\") {
        out += ch;
        escaped = true;
      } else if (ch === '"') {
        out += ch;
        inDouble = false;
        lastSig = '"';
      } else if (ch === "\n") {
        out += "\\n";
      } else if (ch === "\r") {
        out += "\\r";
      } else if (ch === "\t") {
        out += "\\t";
      } else {
        out += ch;
      }
      continue;
    }

    if (inSingle) {
      if (escaped) {
        if (ch === "'") {
          out += "'";
        } else if (ch === '"') {
          out += '\\"';
        } else {
          out += "\\" + ch;
        }
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === "'") {
        out += '"';
        inSingle = false;
        lastSig = '"';
      } else if (ch === '"') {
        out += '\\"';
      } else if (ch === "\n") {
        out += "\\n";
      } else if (ch === "\r") {
        out += "\\r";
      } else if (ch === "\t") {
        out += "\\t";
      } else {
        out += ch;
      }
      continue;
    }

    if (ch === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i + 2);
      i = nl === -1 ? src.length - 1 : nl;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      const endC = src.indexOf("*/", i + 2);
      i = endC === -1 ? src.length - 1 : endC + 1;
      continue;
    }

    if (ch === '"') {
      inDouble = true;
      out += ch;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      out += '"';
      continue;
    }

    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      out += ch;
      continue;
    }

    if (ch === ",") {
      const nextCh = peekNextNonWs(i + 1);
      if (nextCh === "}" || nextCh === "]") {
        continue;
      }
      out += ch;
      lastSig = ",";
      continue;
    }

    if ((lastSig === "{" || lastSig === ",") && /[A-Za-z_$]/.test(ch)) {
      const slice = src.slice(i);
      const keyMatch = slice.match(/^([A-Za-z_$][A-Za-z0-9_$-]*)(\s*:)/);
      if (keyMatch) {
        out += `"${keyMatch[1]}"`;
        i += keyMatch[1].length - 1;
        lastSig = '"';
        continue;
      }
    }

    out += ch;
    lastSig = ch;
  }

  return out;
}

export function repairTruncatedJson(raw) {
  const startIdx = raw.search(/[\{\[]/);
  if (startIdx === -1) throw new Error("No JSON root found");
  const s = raw.slice(startIdx);
  const stack = [];
  let inString = false;
  let escaped = false;
  const safeCutPoints = [];

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      stack.push("{");
    } else if (ch === "[") {
      stack.push("[");
    } else if (ch === "}" || ch === "]") {
      if (stack.length > 0) stack.pop();
      if (stack.length === 0) {
        try {
          return JSON.parse(s.slice(0, i + 1));
        } catch {
          // continue
        }
      } else {
        safeCutPoints.push({ endPos: i + 1, stackSnapshot: stack.slice() });
      }
    }
  }

  const closeStack = (base, st) => {
    let suffix = "";
    for (let k = st.length - 1; k >= 0; k--) {
      suffix += st[k] === "{" ? "}" : "]";
    }
    return base + suffix;
  };

  if (inString) {
    const trimmedEsc = escaped ? s.slice(0, -1) : s;
    const candidate = closeStack(trimmedEsc + '"', stack);
    try {
      return JSON.parse(candidate);
    } catch {
      // fallback to cut points
    }
  }

  for (let c = safeCutPoints.length - 1; c >= Math.max(0, safeCutPoints.length - 60); c--) {
    const pt = safeCutPoints[c];
    const head = s.slice(0, pt.endPos).replace(/,\s*$/, "");
    const candidate = closeStack(head, pt.stackSnapshot);
    try {
      return JSON.parse(candidate);
    } catch {
      // try earlier boundary
    }
  }

  const cleanedTail = s
    .replace(/,\s*"[^"]*"\s*(?::\s*[^,}\]]*)?$/, "")
    .replace(/,\s*$/, "");
  return JSON.parse(closeStack(cleanedTail, stack));
}

export function safeJsonParse(rawText, fallback) {
  const raw = String(rawText || "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```\s*$/i, "")
    .trim();

  if (!raw) {
    if (fallback !== undefined) return fallback;
    throw new Error("Respons JSON dari Gemini kosong.");
  }

  try {
    return JSON.parse(raw);
  } catch {
    const normalized = normalizeLooseJson(raw);
    try {
      return JSON.parse(normalized);
    } catch {
      try {
        return repairTruncatedJson(normalized);
      } catch (repairErr) {
        if (fallback !== undefined) return fallback;
        throw repairErr;
      }
    }
  }
}

export const safeParseJson = safeJsonParse;
export const safeParseGeminiJson = safeJsonParse;
export default safeJsonParse;
