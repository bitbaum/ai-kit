/**
 * The Anthropic key for an offline eval run, and nothing else.
 *
 * `AI_EVAL_ANTHROPIC_KEY` from the environment wins. Otherwise ONLY that
 * variable is read from `/etc/bitbaum/eval/<app>.env` (or `keyFile`): KEY=VALUE
 * lines, never shell-evaluated, every other line ignored. A key file readable
 * by group or others is refused. The key is never printed, logged or written.
 */
import { readFileSync, statSync } from "node:fs";

import { rememberSecret } from "./redact.js";

export const EVAL_KEY_ENV = "AI_EVAL_ANTHROPIC_KEY";
export const EVAL_KEY_DIR = "/etc/bitbaum/eval";

export class EvalKeyError extends Error {
  override name = "EvalKeyError";
}

/** KEY=VALUE lines (optional `export `, optional matching quotes, `#` comments). Nothing is evaluated. */
export function parseEnvText(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2] ?? "";
    const q = value[0];
    if ((q === '"' || q === "'") && value.length >= 2 && value.endsWith(q)) {
      value = value.slice(1, -1);
    }
    out[m[1] as string] = value;
  }
  return out;
}

/** Read an env file as KEY=VALUE pairs. Its values are never echoed. */
export function readEnvFile(path: string): Record<string, string> {
  return parseEnvText(readFileSync(path, "utf8"));
}

export interface LoadEvalKeyOptions {
  app: string;
  env?: Record<string, string | undefined>;
  /** Defaults to `/etc/bitbaum/eval/<app>.env`. */
  keyFile?: string;
}

/** The key, from env or the root-only key file. Throws `EvalKeyError` with a message that never contains it. */
export function loadEvalKey(options: LoadEvalKeyOptions): string {
  const fromEnv = options.env?.[EVAL_KEY_ENV]?.trim();
  if (fromEnv) {
    rememberSecret(fromEnv);
    return fromEnv;
  }
  const file = options.keyFile ?? `${EVAL_KEY_DIR}/${options.app}.env`;
  let mode: number;
  try {
    mode = statSync(file).mode;
  } catch {
    throw new EvalKeyError(
      `no ${EVAL_KEY_ENV} in the environment and no key file at ${file} (or it cannot be read)`,
    );
  }
  if ((mode & 0o077) !== 0) {
    throw new EvalKeyError(
      `refusing key file ${file}: it is readable by group or others (mode ${(mode & 0o777).toString(8)}); run chmod 600 on it`,
    );
  }
  let value: string | undefined;
  try {
    value = readEnvFile(file)[EVAL_KEY_ENV]?.trim();
  } catch {
    throw new EvalKeyError(`cannot read key file ${file}`);
  }
  if (!value) throw new EvalKeyError(`key file ${file} has no ${EVAL_KEY_ENV}= line`);
  rememberSecret(value);
  return value;
}
