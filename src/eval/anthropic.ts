/**
 * One call to the Anthropic Messages API for the eval runner.
 *
 * Native API (`POST https://api.anthropic.com/v1/messages`, anthropic-version
 * 2026-10-21) through an injectable fetch; every attempt (retries too) is
 * reserved against the runner's budget first. No temperature/top_p/top_k is
 * sent: these models reject them. They think adaptively, thinking tokens are
 * billed as output and count against max_tokens, so max_tokens is raised to a
 * floor (`minMaxTokens`) and `output_config.effort` can be set.
 *
 * Messages come in the OpenAI chat shape the apps speak (system/user/
 * assistant with tool_calls/tool) and are translated: system lines to
 * `system`, tool_calls to `tool_use` blocks, tool replies to `tool_result`
 * blocks, OpenAI function tools to `{ name, description, input_schema }`.
 */
import type { ChatMessage, ToolCall } from "../complete.js";
import { costOf } from "../prices.js";
import { BudgetExceededError, pessimisticCost, type EvalBudget } from "./budget.js";
import { errorText, redact } from "./redact.js";

export const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";
export const ANTHROPIC_VERSION = "2026-10-21";
export const DEFAULT_EVAL_MAX_TOKENS = 4096;
/** The least max_tokens a Claude arm sends: thinking counts against it, and a tiny cap answers empty. */
export const DEFAULT_MIN_CLAUDE_TOKENS = 2048;
export const MAX_RETRIES = 2;

export type EvalEffort = "low" | "medium" | "high";

export class AnthropicCallError extends Error {
  override name = "AnthropicCallError";
  constructor(
    message: string,
    readonly status: number | null,
    readonly errorType: string | null,
    readonly uncertain = false,
  ) {
    super(redact(message));
  }
}

/** A task's own cost cap (limits.max_cost_usd) was reached: no request was sent. */
export class TaskCapError extends Error {
  override name = "TaskCapError";
}

export interface AnthropicCallOptions {
  key: string;
  model: string;
  messages: ChatMessage[];
  /** OpenAI function tools (`{ type: "function", function: { name, description, parameters } }`) or Anthropic tools. */
  tools?: unknown[];
  /** OpenAI `response_format`; a JSON format becomes an instruction line in `system`. */
  responseFormat?: unknown;
  /** What the app asked for. */
  maxTokens?: number;
  /** The floor actually sent (default 2048). */
  minMaxTokens?: number;
  effort?: EvalEffort;
  budget: EvalBudget;
  taskId?: string;
  /** Throws (TaskCapError) when this call's worst case would pass the task's own cap. */
  beforeReserve?: (worstCaseUsd: number) => Promise<void> | void;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  /** Per attempt. Default 300 s: a thinking model answers slowly. */
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  onSpend?: (costUsd: number, spentUsd: number, capUsd: number) => void;
}

export interface AnthropicCallResult {
  text: string;
  toolCalls: ToolCall[];
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  retries: number;
  stopReason: string | null;
  maxTokensRequested: number | null;
  maxTokensSent: number;
  /** Set when the answer is not a finished one (stop_reason max_tokens, empty). */
  error?: string;
}

type Block =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; tool_use_id: string; content: string };

export interface AnthropicBody {
  model: string;
  max_tokens: number;
  system?: string;
  messages: Array<{ role: "user" | "assistant"; content: Block[] }>;
  tools?: Array<{ name: string; description?: string; input_schema: unknown }>;
  output_config?: { effort: EvalEffort };
}

function textOf(content: ChatMessage["content"]): string {
  if (content === null || content === undefined) return "";
  if (typeof content === "string") return content;
  return content
    .map((p) => {
      if (p.type === "text") return p.text;
      throw new AnthropicCallError(
        "the eval runner sends text only; this message carries an image",
        null,
        null,
      );
    })
    .join("");
}

function parseArgs(args: string): unknown {
  try {
    const v: unknown = JSON.parse(args || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : { value: v };
  } catch {
    return { _raw: args };
  }
}

/** OpenAI function tools to Anthropic tools; Anthropic-shaped ones pass through. */
export function toAnthropicTools(tools: unknown[]): AnthropicBody["tools"] {
  return tools.map((t) => {
    const o = t as {
      function?: { name: string; description?: string; parameters?: unknown };
      name?: string;
      description?: string;
      input_schema?: unknown;
    };
    if (o.function) {
      return {
        name: o.function.name,
        ...(o.function.description ? { description: o.function.description } : {}),
        input_schema: o.function.parameters ?? { type: "object", properties: {} },
      };
    }
    return {
      name: String(o.name),
      ...(o.description ? { description: o.description } : {}),
      input_schema: o.input_schema ?? { type: "object", properties: {} },
    };
  });
}

function formatLine(format: unknown): string | null {
  const f = format as { type?: string; json_schema?: { schema?: unknown } } | undefined;
  if (!f || (f.type !== "json_object" && f.type !== "json_schema")) return null;
  const schema =
    f.type === "json_schema" && f.json_schema?.schema
      ? ` matching this JSON Schema: ${JSON.stringify(f.json_schema.schema)}`
      : "";
  return `Answer with one JSON object only${schema}. No prose and no code fence.`;
}

/** OpenAI-shaped messages (and tools, response_format) to the Messages API body. */
export function toAnthropicBody(
  model: string,
  messages: ChatMessage[],
  maxTokens: number,
  extra: { tools?: unknown[]; responseFormat?: unknown; effort?: EvalEffort } = {},
): AnthropicBody {
  const system: string[] = [];
  const out: AnthropicBody["messages"] = [];
  const push = (role: "user" | "assistant", blocks: Block[]) => {
    if (blocks.length === 0) return;
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: blocks });
  };
  for (const m of messages) {
    if (m.role === "system") {
      system.push(textOf(m.content));
    } else if (m.role === "user") {
      push("user", [{ type: "text", text: textOf(m.content) }]);
    } else if (m.role === "assistant") {
      const text = textOf(m.content);
      const blocks: Block[] = text ? [{ type: "text", text }] : [];
      for (const c of m.tool_calls ?? []) {
        blocks.push({
          type: "tool_use",
          id: c.id,
          name: c.function.name,
          input: parseArgs(c.function.arguments),
        });
      }
      push("assistant", blocks.length ? blocks : [{ type: "text", text: "" }]);
    } else if (m.role === "tool") {
      push("user", [
        { type: "tool_result", tool_use_id: String(m.tool_call_id), content: textOf(m.content) },
      ]);
    }
  }
  const line = formatLine(extra.responseFormat);
  if (line) system.push(line);
  return {
    model,
    max_tokens: maxTokens,
    ...(system.length ? { system: system.join("\n\n") } : {}),
    messages: out,
    ...(extra.tools?.length ? { tools: toAnthropicTools(extra.tools) } : {}),
    ...(extra.effort ? { output_config: { effort: extra.effort } } : {}),
  };
}

function retryAfterMs(res: Response, attempt: number): number {
  const h = res.headers.get("retry-after");
  const s = h === null ? NaN : Number(h);
  if (Number.isFinite(s) && s >= 0) return Math.min(s, 60) * 1000;
  return Math.min(1000 * 2 ** attempt, 8000);
}

const retryable = (status: number) => status === 429 || status === 529 || status >= 500;

/** Call the Messages API once (plus up to two retries on 429/529/5xx), metered against `budget`. */
export async function anthropicCall(options: AnthropicCallOptions): Promise<AnthropicCallResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const requested = options.maxTokens ?? null;
  const sent = Math.max(
    requested ?? DEFAULT_EVAL_MAX_TOKENS,
    options.minMaxTokens ?? DEFAULT_MIN_CLAUDE_TOKENS,
  );
  const body = toAnthropicBody(options.model, options.messages, sent, {
    ...(options.tools ? { tools: options.tools } : {}),
    ...(options.responseFormat ? { responseFormat: options.responseFormat } : {}),
    ...(options.effort ? { effort: options.effort } : {}),
  });
  const payload = JSON.stringify(body);
  // Everything but the model id and max_tokens is input the model reads.
  const chars = payload.length;
  const who = { ...(options.taskId ? { task_id: options.taskId } : {}), model: options.model };

  for (let attempt = 0; ; attempt++) {
    const estimate = pessimisticCost(options.model, chars, sent);
    await options.beforeReserve?.(estimate);
    const reservation = await options.budget.reserve(estimate, options.model);

    const timeout = AbortSignal.timeout(options.timeoutMs ?? 300_000);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    let res: Response;
    try {
      res = await fetchImpl(ANTHROPIC_URL, {
        method: "POST",
        headers: {
          "x-api-key": options.key,
          "anthropic-version": ANTHROPIC_VERSION,
          "content-type": "application/json",
        },
        body: payload,
        signal,
      });
    } catch (e) {
      // The request may have reached the model: keep the worst case as spent.
      await options.budget.uncertain(reservation, who);
      throw new AnthropicCallError(
        `no reply (outcome unknown, counted at worst case): ${errorText(e)}`,
        null,
        null,
        true,
      );
    }

    if (!res.ok) {
      await options.budget.release(reservation, who);
      let errorType: string | null = null;
      let message = "";
      try {
        const j = (await res.json()) as { error?: { type?: string; message?: string } };
        errorType = j.error?.type ?? null;
        message = j.error?.message ?? "";
      } catch {
        // Not JSON; the status says enough.
      }
      if (retryable(res.status) && attempt < MAX_RETRIES) {
        await sleep(retryAfterMs(res, attempt));
        continue;
      }
      throw new AnthropicCallError(
        `Anthropic answered ${res.status}${errorType ? ` ${errorType}` : ""}${message ? `: ${message}` : ""}`,
        res.status,
        errorType,
      );
    }

    let j: {
      content?: Array<{
        type?: string;
        text?: string;
        id?: string;
        name?: string;
        input?: unknown;
      }>;
      stop_reason?: string | null;
      usage?: Record<string, unknown>;
    };
    try {
      j = (await res.json()) as typeof j;
    } catch (e) {
      await options.budget.uncertain(reservation, who);
      throw new AnthropicCallError(
        `unreadable reply (counted at worst case): ${errorText(e)}`,
        res.status,
        null,
        true,
      );
    }
    const u = j.usage ?? {};
    const num = (k: string) => (typeof u[k] === "number" ? (u[k] as number) : 0);
    // Cache tokens are counted at the full input price: the runner never asks for caching.
    const inputTokens =
      num("input_tokens") + num("cache_creation_input_tokens") + num("cache_read_input_tokens");
    const outputTokens = num("output_tokens");
    const costUsd = costOf("anthropic", options.model, inputTokens, outputTokens) ?? estimate;
    const after = await options.budget.settle(reservation, {
      ...who,
      cost_usd: costUsd,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
    });
    options.onSpend?.(costUsd, after.spent_usd, options.budget.capUsd);

    const blocks = j.content ?? [];
    const text = blocks
      .filter((b) => b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("");
    const toolCalls: ToolCall[] = blocks
      .filter((b) => b.type === "tool_use" && typeof b.name === "string")
      .map((b) => ({
        id: String(b.id),
        name: b.name as string,
        args: JSON.stringify(b.input ?? {}),
      }));
    const stopReason = j.stop_reason ?? null;
    return {
      text,
      toolCalls,
      model: options.model,
      inputTokens,
      outputTokens,
      costUsd,
      retries: attempt,
      stopReason,
      maxTokensRequested: requested,
      maxTokensSent: sent,
      ...(stopReason === "max_tokens"
        ? { error: "max_tokens: the answer was cut off (thinking counts against max_tokens)" }
        : !text && toolCalls.length === 0
          ? { error: `empty answer (stop_reason ${stopReason})` }
          : {}),
    };
  }
}

export { BudgetExceededError };
