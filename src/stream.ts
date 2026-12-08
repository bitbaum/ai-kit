/**
 * The same chain, with the tokens arriving as they are produced.
 *
 * WHY THIS EXISTS
 *
 * Until now this package could not stream. `complete()` is request/response
 * only, so every app that wanted tokens to appear as they arrived used ai-kit
 * for chain selection, 429 classification and health — and then threw all of
 * it away for the one call that matters, hand-rolling a provider client.
 * Measured across the fleet on 2026-09-15: six such clients, four SSE readers
 * (two of them dropping frames on chunk boundaries), and four emitters with
 * divergent headers. The duplication was real, and it was in the wrong place:
 * the apps were not reinventing streaming because streaming is hard, but
 * because the package that owned the chain had no door for it.
 *
 * WHERE THE FALLBACK STOPS, AND WHY
 *
 * A non-streaming walk can try every link, because nothing has been shown to
 * the reader until it returns. A streaming walk cannot. Once the first token
 * has been yielded, falling back to another vendor would replay the answer
 * from the beginning — the reader would watch it restart, or worse, watch two
 * half-answers concatenate.
 *
 * So the boundary is explicit: a link that fails BEFORE its first delta is a
 * link failure and the walk continues, exactly as `complete()` would. A link
 * that fails AFTER it has produced output throws `StreamInterrupted` to the
 * caller. There is no silent recovery, because there is no honest one.
 *
 * This is the reason `openStream` returns only once a first delta has been
 * read: "the vendor answered 200" is not the same claim as "the vendor is
 * producing tokens", and a 200 that then dies is exactly the outage this
 * package already refuses to report as success elsewhere.
 */
import { reasoningBody } from "./reasoning.js";
import { linkMaxTokens, type Link } from "./chain.js";
import {
  LinkFailure,
  linkId,
  sightedOptions,
  type ChatMessage,
  type CompleteOptions,
  type ToolCall,
} from "./complete.js";
import { classifyRateLimit, retryAfterSeconds } from "./limits.js";
import { readQuota, readingFromRefusal, type QuotaReading } from "./meter.js";
import { walkChain, walkLinks } from "./walk.js";
import { refusesSampling } from "./wire.js";

const DEFAULT_TIMEOUT_MS = 30_000;

/** One piece of a turn as it arrives. */
export type StreamDelta =
  /** Text to append. Never empty. */
  | { type: "text"; text: string }
  /**
   * A tool call being assembled. `args` arrives in fragments and is only valid
   * JSON once `end` has been seen for that index.
   */
  | { type: "tool"; index: number; id?: string; name?: string; args?: string }
  /** The turn is over. Carries the assembled whole, so a caller need not. */
  | {
      type: "end";
      id: string;
      link: Link;
      text: string;
      toolCalls: ToolCall[];
      finishReason: string | null;
    };

/** A stream that had already produced output when it broke. */
export class StreamInterrupted extends Error {
  readonly link: Link;
  /** What the reader has already been shown. Not a complete turn. */
  readonly partial: string;
  constructor(link: Link, partial: string, cause: unknown) {
    super(
      `${linkId(link)}: stream broke after ${partial.length} character(s) — ` +
        `not retried on another link, because the reader has already seen this answer: ` +
        `${(cause as Error)?.message ?? String(cause)}`,
    );
    this.name = "StreamInterrupted";
    this.link = link;
    this.partial = partial;
    this.cause = cause;
  }
}

export interface CompleteStreamOptions extends CompleteOptions {
  messages: ChatMessage[];
  /**
   * Give up on a link that has streamed no visible token after this many ms,
   * and walk on. Separate from `timeoutMs`, which bounds the WHOLE stream and
   * so has to allow for a long answer: a link that is thinking silently (or
   * hung) is otherwise waited on for the full `timeoutMs` before the chain
   * moves. Measured on substrata's Ask 2026-09-25: one question spent ~38 s
   * behind an OpenRouter link that never produced a token. Unset = no deadline.
   * Never applied to the chain's last link: there is nowhere to walk on to.
   */
  firstTokenMs?: number;
}

function excerpt(body: string, limit = 300): string {
  const flat = body.replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
}

/**
 * Split an SSE body into `data:` payloads, holding the remainder.
 *
 * The remainder is the whole point. A `ReadableStream` chunk is a TCP-sized
 * slice that ends wherever the network put the boundary — routinely mid-frame.
 * Two of the fleet's four hand-rolled readers split each chunk on newlines and
 * dropped whatever straddled the boundary, which loses a word from a long
 * answer under load and is invisible in every short test.
 */
export function sseFrames(buffer: string): { frames: string[]; rest: string } {
  const lines = buffer.split("\n");
  const rest = lines.pop() ?? "";
  const frames: string[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith(":") || line.startsWith("event:")) continue;
    const payload = line.startsWith("data:") ? line.slice(5).trim() : line;
    if (!payload || payload === "[DONE]") continue;
    frames.push(payload);
  }
  return { frames, rest };
}

type OpenChoice = {
  delta?: {
    content?: unknown;
    tool_calls?: Array<{
      index?: number;
      id?: string;
      function?: { name?: string; arguments?: string };
    }>;
  };
  finish_reason?: string | null;
};

/**
 * `{"a":1}{"b":2}` → two argument strings. The last line of defence for a
 * vendor that concatenates parallel calls into one (see `absorb`): one valid
 * object, or anything that is not a run of objects, is returned unchanged.
 */
export function splitJsonObjects(args: string): string[] {
  const trimmed = args.trim();
  if (!trimmed.startsWith("{")) return [args];
  const parts: string[] = [];
  let depth = 0;
  let inString = false;
  let escaped = false;
  let start = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        parts.push(trimmed.slice(start, i + 1));
        start = i + 1;
        while (start < trimmed.length && /\s/.test(trimmed.charAt(start))) start++;
        if (start < trimmed.length && trimmed.charAt(start) !== "{") return [args];
      }
    }
  }
  if (depth !== 0 || parts.length < 2) return [args];
  return parts.every((p) => {
    try {
      JSON.parse(p);
      return true;
    } catch {
      return false;
    }
  })
    ? parts
    : [args];
}

/** Turn one OpenAI-shaped chunk into deltas. */
function deltasFrom(parsed: unknown): { deltas: StreamDelta[]; finishReason: string | null } {
  const choice = (parsed as { choices?: OpenChoice[] })?.choices?.[0];
  const deltas: StreamDelta[] = [];
  const content = choice?.delta?.content;
  if (typeof content === "string" && content !== "") deltas.push({ type: "text", text: content });
  for (const tc of choice?.delta?.tool_calls ?? []) {
    deltas.push({
      type: "tool",
      index: typeof tc.index === "number" ? tc.index : 0,
      ...(tc.id === undefined ? {} : { id: tc.id }),
      ...(tc.function?.name === undefined ? {} : { name: tc.function.name }),
      ...(tc.function?.arguments === undefined ? {} : { args: tc.function.arguments }),
    });
  }
  return { deltas, finishReason: choice?.finish_reason ?? null };
}

/**
 * Stream a turn from the first link that produces one.
 *
 * Yields `text` and `tool` deltas as they arrive, then exactly one `end`
 * carrying the assembled turn — so a caller that only wants the whole answer
 * can ignore everything until the last event, and a caller rendering live does
 * not have to accumulate it twice.
 *
 * Throws `ChainExhaustedError` if no link produced a first token, and
 * `StreamInterrupted` if one did and then broke. Those are different failures
 * and a caller must be able to tell them apart: the first is "nobody answered",
 * the second is "the reader is looking at half an answer".
 */
export async function* completeStream(
  options: CompleteStreamOptions,
): AsyncGenerator<StreamDelta, void, undefined> {
  const doFetch = options.fetchImpl ?? globalThis.fetch;

  const report = (readings: QuotaReading[]) => {
    if (readings.length === 0 || !options.onQuota) return;
    try {
      options.onQuota(readings);
    } catch {
      /* the caller's sink is the caller's problem */
    }
  };

  // Open a link far enough to know it is really producing tokens. Returning
  // before the first delta would make every 200 look like a success, including
  // the ones that die immediately — and by then the walk is over and fallback
  // is no longer honest.
  // The picture-carrying turn skips the links that cannot read one, exactly as
  // `complete()` does — same helper, so the two paths cannot disagree about
  // which model can see. Throws `NoVisionLinkError` before any request when the
  // whole chain is blind.
  const walk = sightedOptions(options);
  // The deadline is for walking ON; the last link has nowhere to walk to, and
  // a slow answer beats none.
  const lastLink = walkLinks(walk).at(-1);
  const opened = await walkChain(walk, async (link, key) => {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    let late = false;
    const firstTimer =
      options.firstTokenMs === undefined || (lastLink && linkId(lastLink) === linkId(link))
        ? undefined
        : setTimeout(() => {
            late = true;
            controller.abort();
          }, options.firstTokenMs);
    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(firstTimer);
      options.signal?.removeEventListener("abort", onAbort);
    };
    const why = (error: unknown) =>
      late ? `no first token within ${options.firstTokenMs} ms` : (error as Error).message;

    let res!: Response;
    // At most two requests on this link: the second only when the first was
    // refused for a sampling parameter (current Claude models refuse any
    // `temperature`), sent again without it — as complete() does.
    let sampling = options.temperature !== undefined;
    for (;;) {
      try {
        res = await doFetch(`${link.provider.baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "text/event-stream",
            ...options.extraHeaders,
            // Last on purpose — see callLink. A caller may override any header
            // but this one.
            authorization: `Bearer ${key}`,
          },
          body: JSON.stringify({
            model: link.model,
            messages: options.messages,
            stream: true,
            ...maxTokensBody(link, options.maxTokens),
            ...(sampling ? { temperature: options.temperature } : {}),
            ...(options.tools === undefined ? {} : { tools: options.tools }),
            ...reasoningBody(link, options.reasoning),
            ...options.extraBody,
          }),
          signal: controller.signal,
        });
      } catch (error) {
        cleanup();
        throw new LinkFailure(link, `${linkId(link)}: ${why(error)}`);
      }
      if (sampling && res.status === 400) {
        const peek = await res
          .clone()
          .text()
          .catch(() => "");
        if (refusesSampling(res.status, peek)) {
          sampling = false;
          continue;
        }
      }
      break;
    }

    report(readQuota(res.headers, link));

    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => "");
      cleanup();
      if (res.status === 429) {
        const kind = classifyRateLimit(text);
        const retryAfter = retryAfterSeconds(text);
        // `size` excluded for the same reason as in complete(): that 429 means
        // this prompt was too big, not that the allowance is gone.
        if (kind !== "size") report([readingFromRefusal(link, retryAfter)]);
        throw new LinkFailure(link, `${linkId(link)}: 429 ${kind} — ${excerpt(text)}`, {
          status: 429,
          kind,
          retryAfter,
        });
      }
      throw new LinkFailure(link, `${linkId(link)}: ${res.status} — ${excerpt(text)}`, {
        status: res.status,
      });
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const queued: StreamDelta[] = [];
    let finishReason: string | null = null;

    // Pull until the first delta, so a 200 that produces nothing demotes like
    // any other dead link instead of being reported as a served turn.
    try {
      while (queued.length === 0) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const { frames, rest } = sseFrames(buffer);
        buffer = rest;
        for (const f of frames) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(f);
          } catch {
            continue;
          }
          const got = deltasFrom(parsed);
          if (got.finishReason) finishReason = got.finishReason;
          queued.push(...got.deltas);
        }
      }
    } catch (error) {
      cleanup();
      reader.releaseLock();
      throw new LinkFailure(link, `${linkId(link)}: ${why(error)}`);
    }
    // The first token arrived: from here only `timeoutMs` bounds the stream.
    clearTimeout(firstTimer);

    if (queued.length === 0) {
      cleanup();
      reader.releaseLock();
      // A 200 that carries no content is an outage wearing a success code —
      // the same judgement complete() makes about an empty completion.
      throw new LinkFailure(link, `${linkId(link)}: 200 but the stream ended with no content`, {
        status: res.status,
      });
    }

    return { link, reader, decoder, buffer, queued, finishReason, cleanup };
  });

  const { link, reader, decoder, cleanup } = opened;
  let buffer = opened.buffer;
  let finishReason = opened.finishReason;
  const text: string[] = [];
  const tools = new Map<number, { id?: string; name?: string; args: string }>();
  // Which assembled call each wire `index` is currently filling. Usually the
  // index itself; see below for when it is not.
  const slotOf = new Map<number, number>();
  let nextSlot = 0;

  const absorb = (d: StreamDelta) => {
    if (d.type === "text") text.push(d.text);
    else if (d.type === "tool") {
      // Gemini's OpenAI-compatible stream sends PARALLEL calls with no `index`
      // (read as 0), each with its own `id`. Keyed on the index alone they were
      // glued into one call — `{"query":"Russia"}{"kind":"country",...}` — whose
      // arguments parse to nothing, so every call ran empty (seen live in
      // Substrata's Ask, 2026-10-02). A new id on a slot that already holds a
      // named call is a new call.
      let slot = slotOf.get(d.index);
      const held = slot === undefined ? undefined : tools.get(slot);
      if (
        slot === undefined ||
        (d.id !== undefined &&
          held?.id !== undefined &&
          held.id !== d.id &&
          held.name !== undefined)
      ) {
        slot = Math.max(nextSlot, d.index);
        nextSlot = slot + 1;
        slotOf.set(d.index, slot);
      }
      const cur = tools.get(slot) ?? { args: "" };
      if (d.id !== undefined) cur.id = d.id;
      if (d.name !== undefined) cur.name = d.name;
      if (d.args !== undefined) cur.args += d.args;
      tools.set(slot, cur);
    }
  };

  try {
    for (const d of opened.queued) {
      absorb(d);
      yield d;
    }

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const { frames, rest } = sseFrames(buffer);
      buffer = rest;
      for (const f of frames) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(f);
        } catch {
          continue;
        }
        const got = deltasFrom(parsed);
        if (got.finishReason) finishReason = got.finishReason;
        for (const d of got.deltas) {
          absorb(d);
          yield d;
        }
      }
    }
  } catch (error) {
    // Already showed the reader something. Say so precisely rather than
    // pretending the chain can rescue it.
    throw new StreamInterrupted(link, text.join(""), error);
  } finally {
    cleanup();
    try {
      reader.releaseLock();
    } catch {
      /* already released */
    }
  }

  const toolCalls: ToolCall[] = [...tools.entries()]
    .sort((a, b) => a[0] - b[0])
    .flatMap(([, t]) =>
      splitJsonObjects(t.args).map((args, i) => ({
        id: i === 0 ? (t.id ?? "") : `${t.id ?? "call"}-${i}`,
        name: t.name ?? "",
        args,
      })),
    )
    .filter((t) => t.name !== "");

  // A reader's own key working says nothing about the site's AI.
  (link.provider.byok ? undefined : options.health)?.recordSuccess();
  yield {
    type: "end",
    id: linkId(link),
    link,
    text: text.join(""),
    toolCalls,
    finishReason,
  };
}

/** `max_tokens` for this link: the caller's, lowered to the link's cap (chain.ts). */
function maxTokensBody(link: Link, requested?: number): { max_tokens?: number } {
  const value = linkMaxTokens(link, requested);
  return value === undefined ? {} : { max_tokens: value };
}
