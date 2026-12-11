/**
 * Fidelity guard for the prompt optimizer.
 *
 * A rewrite may not silently drop facts. This module compares the draft with
 * the rewritten prompt and reports the concrete tokens a reader would miss:
 * numbers, dates, URLs, emails, quoted requirements and identifiers. Plain
 * prose is not a fact, so it is never reported. Every value is an exact
 * substring of the draft, so the caller can show the list as a warning.
 *
 * The scans are linear and the module has no dependencies: a 60k-character
 * draft is checked on every rewrite without a visible pause.
 */

const MAX_MISSING = 8;
const MAX_CHECKED = 200;

const QUOTE_CLOSERS = new Map([
  ["「", "」"],
  ["“", "”"],
  ['"', '"'],
  ["'", "'"],
  ["`", "`"],
]);

// Dotted abbreviations are prose, not identifiers worth preserving.
const PROSE_ABBREVIATIONS = new Set(["e.g", "i.e", "a.m", "p.m", "u.s", "u.k"]);

const DATE_RE = /^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}$/;
const DATETIME_RE =
  /^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}T\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?$/;
const TIME_RE = /^\d{1,2}:\d{2}(?::\d{2})?$/;
const NUMBER_RE = /^-?(?:\d+(?:[.,]\d+)*|\.\d+)%?$/;
const DIGIT_LABEL_RE = /^-?\d+[A-Za-z][A-Za-z0-9]*$/;
const NUMERIC_RANGE_RE = /^-?\d[\d.,:/%-]*$/;
const DOMAIN_RE = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;
const LOCAL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._%+-]*[A-Za-z0-9])?$/;

const ASCII_TOKEN = new Uint8Array(128);
for (const ch of "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_.:/-") {
  ASCII_TOKEN[ch.charCodeAt(0)] = 1;
}

const ASCII_URL = new Uint8Array(128);
for (let code = 33; code < 127; code += 1) ASCII_URL[code] = 1;
for (const ch of "\"'`<>") ASCII_URL[ch.charCodeAt(0)] = 0;

function isWordChar(code) {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isLocalChar(code) {
  return (
    isWordChar(code) ||
    code === 46 || // .
    code === 95 || // _
    code === 45 || // -
    code === 43 || // +
    code === 37 // %
  );
}

function isDomainChar(code) {
  return isWordChar(code) || code === 46 || code === 45;
}

function isTokenChar(code) {
  return code < 128 && ASCII_TOKEN[code] === 1;
}

/** Copy `source`, replacing each `[start, end)` range with spaces. */
function blankRanges(source, ranges) {
  if (ranges.length === 0) return source;
  const sorted = ranges.slice().sort((a, b) => a[0] - b[0]);
  let out = "";
  let cursor = 0;
  for (const [start, end] of sorted) {
    if (start < cursor) continue;
    if (start > cursor) out += source.slice(cursor, start);
    out += " ".repeat(end - start);
    cursor = end;
  }
  if (cursor < source.length) out += source.slice(cursor);
  return out;
}

function trimUrlEnd(text, start, end) {
  let open = 0;
  let close = 0;
  for (let i = start; i < end; i += 1) {
    if (text[i] === "(") open += 1;
    else if (text[i] === ")") close += 1;
  }
  while (end > start) {
    const ch = text[end - 1];
    if (ch === "." || ch === "," || ch === ";" || ch === ":" || ch === "!" || ch === "?") {
      end -= 1;
    } else if (ch === "]" || ch === "}") {
      end -= 1;
    } else if (ch === ")" && close > open) {
      close -= 1;
      end -= 1;
    } else {
      break;
    }
  }
  return end;
}

/** Quoted spans survive as a whole; quote style itself may change. */
function collectQuoted(source, add) {
  const spans = [];
  const exhausted = new Set();
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    const closer = QUOTE_CLOSERS.get(ch);
    if (closer === undefined || exhausted.has(ch)) continue;
    // An apostrophe inside a word is not an opening quote.
    if (ch === "'" && i > 0 && isWordChar(source.charCodeAt(i - 1))) continue;
    const end = source.indexOf(closer, i + 1);
    if (end === -1) {
      exhausted.add(ch);
      continue;
    }
    const value = source.slice(i + 1, end).trim();
    const closesWord = ch === "'" && isWordChar(source.charCodeAt(end + 1));
    if (value.length >= 2 && !closesWord) {
      add("quoted", value, i);
      spans.push([i, end + 1]);
    }
    i = end;
  }
  return spans;
}

function collectUrls(text, add) {
  const spans = [];
  let from = 0;
  while (from < text.length) {
    const at = text.indexOf("http", from);
    if (at === -1) break;
    const schemeLength = text.startsWith("https://", at) ? 8 : text.startsWith("http://", at) ? 7 : 0;
    if (schemeLength === 0) {
      from = at + 1;
      continue;
    }
    let end = at + schemeLength;
    while (end < text.length && ASCII_URL[text.charCodeAt(end)] === 1) end += 1;
    end = trimUrlEnd(text, at, end);
    if (end > at + schemeLength) {
      add("url", text.slice(at, end), at);
      spans.push([at, end]);
    }
    from = Math.max(end, at + 1);
  }
  return spans;
}

function collectEmails(text, add) {
  const spans = [];
  let from = 0;
  while (from < text.length) {
    const at = text.indexOf("@", from);
    if (at === -1) break;
    let start = at;
    while (start > 0 && isLocalChar(text.charCodeAt(start - 1))) start -= 1;
    let end = at + 1;
    while (end < text.length && isDomainChar(text.charCodeAt(end))) end += 1;
    let domainEnd = end;
    while (domainEnd > at + 1 && (text[domainEnd - 1] === "." || text[domainEnd - 1] === "-")) {
      domainEnd -= 1;
    }
    const local = text.slice(start, at);
    const domain = text.slice(at + 1, domainEnd);
    if (LOCAL_RE.test(local) && DOMAIN_RE.test(domain) && domainEnd > at + 1) {
      add("url", text.slice(start, domainEnd), start);
      spans.push([start, domainEnd]);
      from = domainEnd;
    } else {
      from = at + 1;
    }
  }
  return spans;
}

function isIdentifier(value) {
  if (value.length < 2) return false;
  if (!/^[A-Za-z.]/.test(value)) return false;
  if (!/[A-Za-z]/.test(value)) return false;
  const structured =
    /[_.:/-]/.test(value) ||
    /\d/.test(value) ||
    /[a-z][A-Z]/.test(value) ||
    /^[A-Z]{2,}$/.test(value);
  if (!structured) return false;
  return !PROSE_ABBREVIATIONS.has(value.toLowerCase());
}

function classify(value) {
  if (DATETIME_RE.test(value) || DATE_RE.test(value) || TIME_RE.test(value)) return "date";
  if (NUMBER_RE.test(value) || DIGIT_LABEL_RE.test(value) || NUMERIC_RANGE_RE.test(value)) {
    return "number";
  }
  if (isIdentifier(value)) return "identifier";
  return null;
}

function collectTokens(text, add) {
  let i = 0;
  while (i < text.length) {
    if (!isTokenChar(text.charCodeAt(i))) {
      i += 1;
      continue;
    }
    let end = i + 1;
    while (end < text.length && isTokenChar(text.charCodeAt(end))) end += 1;
    let start = i;
    while (start < end && text[start] === "/") start += 1;
    let trimmedEnd = end;
    while (trimmedEnd > start) {
      const ch = text[trimmedEnd - 1];
      if (ch === "." || ch === "," || ch === ":" || ch === "-") trimmedEnd -= 1;
      else break;
    }
    if (trimmedEnd > start) {
      const value = text.slice(start, trimmedEnd);
      const kind = classify(value);
      if (kind !== null) add(kind, value, start);
    }
    i = end;
  }
}

/** Collect unique candidates in document order. */
function collectCandidates(source) {
  const byKey = new Map();
  const add = (kind, value, index) => {
    const key = `${kind}\u0000${value}`;
    if (!byKey.has(key)) byKey.set(key, { kind, value, index });
  };

  const quoted = collectQuoted(source, add);
  let text = blankRanges(source, quoted);
  const urls = collectUrls(text, add);
  text = blankRanges(source, quoted.concat(urls));
  const emails = collectEmails(text, add);
  text = blankRanges(source, quoted.concat(urls, emails));
  collectTokens(text, add);

  return [...byKey.values()].sort((a, b) => a.index - b.index);
}

/**
 * @param {string} before the user's draft
 * @param {string} after the model's rewrite
 * @returns {{ok: boolean, missing: Array<{kind: string, value: string}>, checked: number, truncated: boolean}}
 */
export function auditFidelity(before, after) {
  const source = typeof before === "string" ? before : "";
  const target = typeof after === "string" ? after : "";
  const candidates = collectCandidates(source);
  const missing = [];
  let checked = 0;
  let truncated = false;

  for (const candidate of candidates) {
    if (checked >= MAX_CHECKED) {
      truncated = true;
      break;
    }
    checked += 1;
    if (target.includes(candidate.value)) continue;
    if (missing.length >= MAX_MISSING) {
      truncated = true;
      break;
    }
    missing.push({ kind: candidate.kind, value: candidate.value });
  }

  return { ok: missing.length === 0, missing, checked, truncated };
}
