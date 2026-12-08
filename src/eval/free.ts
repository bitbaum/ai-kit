/**
 * The free arm: the kit's own free chain through `complete()`, never Grok/xAI
 * and never a paid link, writing its usage events under `<out>/_private/usage`
 * instead of the fleet's usage log.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { freeChain, usableChain, type Env, type Link } from "../chain.js";
import { complete, linkId, type ChatMessage, type ToolCall } from "../complete.js";
import { isPaidProvider } from "../spend.js";
import { EVAL_KEY_ENV } from "./keys.js";

/** Grok/xAI by provider id, host, key name or model id. Never used by the eval runner. */
export function isGrokLink(link: Link): boolean {
  const p = link.provider;
  return /(^|[^a-z])(x-?ai|grok)/i.test(`${p.id} ${p.baseUrl} ${p.keyEnv} ${link.model}`);
}

/** The environment the free arm runs with: no paid links, usage events kept private, no eval key. */
export function freeArmEnv(env: Env, outDir: string): Env {
  const usage = join(outDir, "_private", "usage");
  mkdirSync(usage, { recursive: true });
  const out: Env = { ...env, AI_USAGE_DIR: usage, AI_PAID_DISABLED: "1" };
  delete out[EVAL_KEY_ENV];
  return out;
}

/** The free links the runner may use: `usableChain(freeChain(prefix))` minus Grok and anything paid. */
export function evalFreeLinks(env: Env, prefix = "AI", chain?: Link[]): Link[] {
  return (chain ?? usableChain(freeChain(prefix), env)).filter(
    (l) => !isGrokLink(l) && !isPaidProvider(l.provider),
  );
}

export interface FreeCallResult {
  text: string;
  linkId: string;
  toolCalls: ToolCall[];
  inputTokens: number | null;
  outputTokens: number | null;
}

export async function freeCall(options: {
  messages: ChatMessage[];
  maxTokens?: number;
  temperature?: number;
  tools?: unknown[];
  timeoutMs?: number;
  links: Link[];
  env: Env;
  app: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<FreeCallResult> {
  if (options.links.length === 0) {
    throw new Error(
      "no free link is usable: set a free provider key (GROQ_API_KEY, OPENROUTER_API_KEY) or pass --env-file",
    );
  }
  const r = await complete({
    messages: options.messages,
    chain: options.links,
    env: options.env,
    app: options.app,
    feature: "eval",
    ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
    ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
    ...(options.tools ? { tools: options.tools } : {}),
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });
  const usage = (
    r.raw as { usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } } | null
  )?.usage;
  const n = (v: unknown) => (typeof v === "number" ? v : null);
  return {
    text: r.text,
    linkId: linkId(r.link),
    toolCalls: r.toolCalls,
    inputTokens: n(usage?.prompt_tokens),
    outputTokens: n(usage?.completion_tokens),
  };
}
