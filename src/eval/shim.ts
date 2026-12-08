/**
 * `ctx.shim(fn)`: while `fn` runs, `globalThis.fetch` is wrapped so every
 * OpenAI-shape chat-completions request the app's own chain makes (any host;
 * URL path ending in /chat/completions) goes to `route`; every other request
 * (database, search, images) passes through untouched. Restored in `finally`.
 * Tasks run one at a time, so the global is never shared between two tasks.
 */
import type { ToolCall } from "../complete.js";

export interface ShimRequest {
  url: string;
  body: Record<string, unknown>;
  init: RequestInit | undefined;
  /** The fetch that was in place before the shim (the real network). */
  original: typeof fetch;
}

export type ShimRoute = (req: ShimRequest) => Promise<Response>;

function urlOf(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return (input as Request).url;
}

export function isChatCompletions(url: string): boolean {
  try {
    return /\/chat\/completions\/?$/.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

let active = false;

export async function withFetchShim<T>(route: ShimRoute, fn: () => Promise<T> | T): Promise<T> {
  if (active) throw new Error("ctx.shim is already active: tasks and shims run one at a time");
  const original = globalThis.fetch;
  const shimmed = async (
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ): Promise<Response> => {
    const url = urlOf(input);
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    if (method !== "POST" || !isChatCompletions(url)) return original(input, init);
    let text: string;
    if (typeof init?.body === "string") text = init.body;
    else if (input instanceof Request) text = await input.clone().text();
    else if (init?.body instanceof Uint8Array) text = new TextDecoder().decode(init.body);
    else text = String(init?.body ?? "{}");
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return original(input, init);
    }
    return route({ url, body, init, original });
  };
  globalThis.fetch = shimmed as typeof fetch;
  active = true;
  try {
    return await fn();
  } finally {
    active = false;
    globalThis.fetch = original;
  }
}

/** An OpenAI chat-completions response for the app's own parser. */
export function openAIResponse(r: {
  text: string;
  toolCalls: ToolCall[];
  stopReason: string | null;
  inputTokens: number;
  outputTokens: number;
}): Response {
  const finish = r.toolCalls.length
    ? "tool_calls"
    : r.stopReason === "max_tokens"
      ? "length"
      : "stop";
  const body = {
    id: `eval-${Date.now()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: "eval",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: r.text || null,
          ...(r.toolCalls.length
            ? {
                tool_calls: r.toolCalls.map((c) => ({
                  id: c.id,
                  type: "function",
                  function: { name: c.name, arguments: c.args },
                })),
              }
            : {}),
        },
        finish_reason: finish,
      },
    ],
    usage: {
      prompt_tokens: r.inputTokens,
      completion_tokens: r.outputTokens,
      total_tokens: r.inputTokens + r.outputTokens,
    },
  };
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

/** An OpenAI-shaped error response (what a vendor would send), so the app's chain handles it its own way. */
export function openAIError(status: number, message: string, type = "eval_error"): Response {
  return new Response(JSON.stringify({ error: { message, type } }), {
    status,
    headers: { "content-type": "application/json" },
  });
}
