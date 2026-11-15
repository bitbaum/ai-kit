/**
 * What a person types into an AI feature — fitted, never refused; and, when a
 * request truly cannot be used, a sentence that says what to change.
 *
 * WHY THIS LIVES HERE
 * -------------------
 * On 15 Nov 2026 a person pasted a short chat log (about 1,500 characters) into
 * OrangeCat's "Ask Cat → What would you like to write about?" box and got back
 * "Invalid request". The route had capped the topic at 300 characters with a
 * zod `.max(300)` and answered the failed parse with that bare phrase. Two
 * defects, each a dead end on its own:
 *
 *   1. A brief for a model is not a database column. Pasted notes, a chat or an
 *      email ARE the topic; a model reads them fine. The only real ceiling is
 *      the model's context, and the model layer — this package — is the one
 *      place that knows it. So a brief is FITTED (`fitPromptText`): kept whole
 *      when it fits, otherwise its beginning and end are kept and the middle is
 *      marked as left out. The person always gets an answer.
 *
 *   2. "Invalid request" names neither the field nor the fix. Every app
 *      re-wrote that string per route. `explainInputIssues` turns validation
 *      issues (zod v3/v4 shape, or anything alike) into sentences that name the
 *      field, the limit and what to do — and never returns the bare phrase.
 *
 * Pure, dependency-free, safe in the browser and on the server.
 */

/**
 * The most characters of free text a single brief sends to a model.
 *
 * ~12k characters is ~3k tokens: room for a pasted chat or a page of notes,
 * while leaving the rest of a free model's smallest per-request ceiling (6000
 * TPM on Groq's 8B model, see ./limits.ts) to the system prompt, the person's
 * context and the answer.
 */
export const PROMPT_TEXT_MAX_CHARS = 12_000;

export interface FittedText {
  /** The text to send: trimmed, and within the limit. */
  text: string;
  /** True when part of the middle was left out to fit. */
  clipped: boolean;
  /** Characters in the trimmed input, before fitting. */
  chars: number;
}

const MARKER = (n: number) => `\n\n[… ${n.toLocaleString("en-US")} characters left out …]\n\n`;

/** Index of the last whitespace at or before `at`, if one is reasonably close. */
function cutBack(text: string, at: number): number {
  const slack = Math.min(200, Math.floor(at / 4));
  for (let i = at; i > at - slack && i > 0; i--) {
    if (/\s/.test(text[i]!)) return i;
  }
  return at;
}

/** Index of the first whitespace at or after `at`, if one is reasonably close. */
function cutForward(text: string, at: number): number {
  const slack = Math.min(200, Math.floor((text.length - at) / 4));
  for (let i = at; i < at + slack && i < text.length; i++) {
    if (/\s/.test(text[i]!)) return i + 1;
  }
  return at;
}

/**
 * Fit free text for a prompt. Never throws and never refuses: anything that is
 * not a string becomes "", text within `maxChars` is returned trimmed, and
 * longer text keeps its first ~70% and last ~30% around a marker saying how
 * much was left out (the opening states the subject, the end is usually the
 * point being made). Cuts fall on whitespace where one is close.
 */
export function fitPromptText(
  input: unknown,
  maxChars: number = PROMPT_TEXT_MAX_CHARS,
): FittedText {
  const text = typeof input === "string" ? input.trim() : "";
  const chars = text.length;
  const limit = Math.max(1, Math.floor(maxChars));
  if (chars <= limit) return { text, clipped: false, chars };

  // Reserve room for the marker, sized for the worst case.
  const room = Math.max(1, limit - MARKER(chars).length);
  const headEnd = cutBack(text, Math.ceil(room * 0.7));
  const tailStart = cutForward(text, chars - Math.floor(room * 0.3));
  const head = text.slice(0, headEnd).trimEnd();
  const tail = text.slice(tailStart).trimStart();
  const left = chars - head.length - tail.length;
  const out = (head + MARKER(left) + tail).slice(0, limit);
  return { text: out, clipped: true, chars };
}

/** A validation issue: zod v3 and v4 issues fit this, and so does a hand-made one. */
export interface InputIssue {
  path?: readonly PropertyKey[];
  code?: string;
  message?: string;
  /** zod: the limit of a too_big / too_small issue. */
  maximum?: number | bigint;
  minimum?: number | bigint;
  /** zod v4 `origin` ("string", "array", "number", …); v3 `type`. */
  origin?: string;
  type?: string;
  /** invalid_type */
  expected?: string;
  received?: string;
  /** zod v4 invalid_value `values`; v3 invalid_enum_value `options`. */
  values?: readonly unknown[];
  options?: readonly unknown[];
}

export interface ExplainOptions {
  /** Field names as the person sees them, keyed by dotted path: { topic: "Your topic" }. */
  labels?: Readonly<Record<string, string>>;
  /** The body that was validated, so a message can say how long the text actually was. */
  input?: unknown;
  /** At most this many issues are described (default 3). */
  max?: number;
}

const FALLBACK =
  "This request could not be read. Your text is unchanged: reload the page and try again.";

function humanize(key: string): string {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .toLowerCase();
  return words ? words[0]!.toUpperCase() + words.slice(1) : "This field";
}

function valueAt(input: unknown, path: readonly PropertyKey[]): unknown {
  let cur: unknown = input;
  for (const key of path) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = (cur as Record<PropertyKey, unknown>)[key];
  }
  return cur;
}

const n = (v: number | bigint) => Number(v).toLocaleString("en-US");

function describe(issue: InputIssue, opts: ExplainOptions): string {
  const path = issue.path ?? [];
  const key = path.filter((p) => typeof p !== "symbol").join(".");
  if (!path.length) {
    return issue.code === "invalid_type"
      ? "The request was empty or not in the expected format. Reload the page and try again."
      : FALLBACK;
  }
  const label =
    opts.labels?.[key] ??
    humanize(String([...path].reverse().find((p) => typeof p === "string") ?? key));
  const value = valueAt(opts.input, path);
  const kind = issue.origin ?? issue.type;

  switch (issue.code) {
    case "too_big": {
      if (issue.maximum === undefined) break;
      if (kind === "string" || typeof value === "string") {
        const have =
          typeof value === "string" ? ` is ${n(value.length)} characters;` : " is too long;";
        return `${label}${have} the limit is ${n(issue.maximum)}. Shorten it, or put the rest in the main text, and try again.`;
      }
      if (kind === "array" || Array.isArray(value)) {
        return `${label} has too many items: the limit is ${n(issue.maximum)}. Remove some and try again.`;
      }
      return `${label} must be at most ${n(issue.maximum)}. Lower it and try again.`;
    }
    case "too_small": {
      if (issue.minimum === undefined) break;
      if (kind === "string" || typeof value === "string") {
        return Number(issue.minimum) <= 1
          ? `${label} is empty. Fill it in and try again.`
          : `${label} needs at least ${n(issue.minimum)} characters. Add a little more and try again.`;
      }
      if (kind === "array" || Array.isArray(value)) {
        return `${label} needs at least ${n(issue.minimum)} item${Number(issue.minimum) === 1 ? "" : "s"}. Add one and try again.`;
      }
      return `${label} must be at least ${n(issue.minimum)}. Raise it and try again.`;
    }
    case "invalid_type":
      if (value === undefined || issue.received === "undefined") {
        return `${label} is missing. Fill it in and try again.`;
      }
      return issue.expected
        ? `${label} must be ${/^[aeiou]/.test(issue.expected) ? "an" : "a"} ${issue.expected}. Correct it and try again.`
        : `${label} is not in the expected format. Correct it and try again.`;
    case "invalid_value":
    case "invalid_enum_value": {
      const choices = (issue.values ?? issue.options ?? []).map(String).filter(Boolean);
      if (choices.length) {
        return `${label} must be one of: ${choices.slice(0, 8).join(", ")}. Pick one and try again.`;
      }
      break;
    }
  }
  const detail = issue.message?.trim();
  return detail
    ? `${label}: ${detail.replace(/\.$/, "")}. Correct it and try again.`
    : `${label} is not valid. Correct it and try again.`;
}

/**
 * One actionable message for a failed validation: each problem names its field,
 * the limit, and what to do. Accepts an issue list or anything carrying
 * `issues` (a ZodError, `safeParse(...).error`). Never returns a bare
 * "Invalid request": with nothing to go on it says what the person can do.
 */
export function explainInputIssues(
  issues: readonly InputIssue[] | { issues?: readonly InputIssue[] } | null | undefined,
  opts: ExplainOptions = {},
): string {
  const list = Array.isArray(issues)
    ? (issues as readonly InputIssue[])
    : ((issues as { issues?: readonly InputIssue[] } | null | undefined)?.issues ?? []);
  if (!list.length) return FALLBACK;
  const seen = new Set<string>();
  for (const issue of list) {
    seen.add(describe(issue, opts));
    if (seen.size >= (opts.max ?? 3)) break;
  }
  return [...seen].join(" ");
}
