/**
 * Which model answers one request: the reader's own key, the model a plan
 * buys, or the free ones.
 *
 * WHY IT IS HERE. Heidi offered all three and wrote the rules for it in its
 * own `lib/domain/model/`: read a key that arrives with a request, never fall
 * from a reader's paid model to ours, let a reader ask one free model first,
 * never let a request name a paid model. Solon then needed the same rules
 * (owner, 2026-11-30: "We need to package this stuff. Those all should be
 * options"), and a second copy of rules about whose money a call spends is how
 * one of them ends up wrong. They are here once; a product passes its free
 * chain, what its plan buys, and what the request carried.
 *
 * The screen for the same choice is `@bitbaum/chatkit`'s `useModelOptions`,
 * which sends what `chooseChain` reads.
 */
import { byokChain, byokVendor, type ByokConfig } from "./byok.js";
import { probeByokKey } from "./byok-probe.js";
import type { Env, Link } from "./chain.js";

const MAX_KEY = 400;
const MAX_MODEL = 200;

/**
 * A reader's own key as it arrived with a request, or null.
 *
 * Accepts the shape chatkit's sheet saves (`{ vendor, key, model }`) and
 * ai-kit's own (`{ vendor, apiKey, model }`). The vendor is looked up in the
 * closed list, never trusted: that list is what keeps a request from pointing
 * this server at an address of its choosing. A key with a line break or a
 * space is refused: that is how a header is smuggled.
 */
export function readOwnKey(raw: unknown): ByokConfig | null {
  if (!raw || typeof raw !== "object") return null;
  const v = raw as Record<string, unknown>;
  const vendor = typeof v.vendor === "string" ? byokVendor(v.vendor) : undefined;
  const held = typeof v.apiKey === "string" ? v.apiKey : typeof v.key === "string" ? v.key : "";
  const apiKey = held.trim();
  const model = typeof v.model === "string" ? v.model.trim() : "";
  if (!vendor) return null;
  if (apiKey.length < 8 || apiKey.length > MAX_KEY || /\s/.test(apiKey)) return null;
  if (!model || model.length > MAX_MODEL || /[\r\n]/.test(model)) return null;
  return { vendor: vendor.id, apiKey, model };
}

const isFree = (link: Link) => !link.provider.paid && !link.provider.byok;

/**
 * The chain with the model the reader asked for tried first.
 *
 * A pick only REORDERS: the rest stands behind it, so a picked model that is
 * down costs a fallback, not an unanswered turn. It is matched against the
 * links this deployment runs, so a request cannot name a model it does not
 * have, and a paid link is never moved to the front, whatever is named.
 */
export function preferFirst<L extends Link>(chain: readonly L[], prefer: unknown): L[] {
  if (typeof prefer !== "string" || !prefer) return [...chain];
  const first = chain.filter((link) => link.model === prefer && isFree(link));
  if (first.length === 0) return [...chain];
  return [...first, ...chain.filter((link) => !first.includes(link))];
}

/** The models a reader may ask first: the free ones, each once, in the chain's order. */
export function pickableModels(chain: readonly Link[]): string[] {
  return [...new Set(chain.filter(isFree).map((link) => link.model))];
}

/** Whose model answers: the reader's own key, the product's plan, or the free ones. */
export type AnsweredBy = "own" | "plan" | "free";

export interface ChooseChainOptions {
  /** The product's free chain, usable links only (`usableChain(freeChain(APP), env)`). */
  free: readonly Link[];
  /** The deployment's env, which holds the product's own keys. */
  env: Env;
  /** What the request carried as the reader's own key; anything else is ignored. */
  own?: unknown;
  /** The free model the reader asked to be tried first. */
  prefer?: unknown;
  /** What the product's plan buys, strongest first. Tried before the free chain. */
  plan?: readonly Link[];
  /** Whether THIS reader holds the plan. Decided by the product, never by the request. */
  entitled?: boolean;
  /** Sent as attribution where the reader's vendor publishes it (OpenRouter). */
  site?: { url: string; title: string };
}

export interface ChosenChain {
  chain: Link[];
  /** Pass to `complete()` / `completeStream()` with the chain: a reader's key lives only here. */
  env: Env;
  by: AnsweredBy;
  extraHeaders?: Record<string, string>;
}

/**
 * The chain for one request.
 *
 * - A reader's OWN KEY replaces everything. Falling through to the product's
 *   models after theirs failed would spend the product's budget on a turn they
 *   pay for and silently answer with a model they did not choose.
 * - A reader with the PLAN gets what it buys first, and the free chain behind
 *   it: a paid model having a bad minute must not leave them without an answer.
 * - Everybody else gets the FREE chain, with their pick first.
 *
 * An empty `chain` means this deployment has no model for this reader; say so,
 * do not treat it as an error.
 */
export function chooseChain(opts: ChooseChainOptions): ChosenChain {
  const own = readOwnKey(opts.own);
  if (own) {
    const built = byokChain(own, opts.site);
    return {
      chain: built.chain,
      // The key is added to a copy: it never reaches the deployment's env.
      env: { ...opts.env, ...built.env },
      by: "own",
      ...(built.extraHeaders ? { extraHeaders: built.extraHeaders } : {}),
    };
  }
  const free = preferFirst(opts.free, opts.prefer);
  if (opts.entitled && opts.plan?.length)
    return { chain: [...opts.plan, ...free], env: opts.env, by: "plan" };
  return { chain: free, env: opts.env, by: "free" };
}

/** Anything shaped like a vendor key, removed from text that goes back to a browser or into a log. */
export function redactKeys(text: string): string {
  return text.replace(
    /\b(sk-[A-Za-z0-9_-]{8,}|gsk_[A-Za-z0-9]{8,}|xai-[A-Za-z0-9_-]{8,}|csk-[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{20,})/g,
    "<key>",
  );
}

/** What a product's check route answers; chatkit's `ModelCheck` has this shape. */
export interface OwnKeyCheck {
  ok: boolean;
  /** False when the vendor could not be reached: not the key's fault. */
  reachable: boolean;
  /** The vendor's own words when it refused, with anything key-shaped removed. */
  message: string;
  /** The models this key can use, best first. */
  models: string[];
  suggested: string | null;
}

/**
 * The whole of a product's "does this key work" route: the body it was sent
 * (`{ vendor, key }`), the status to answer with and the JSON to send.
 *
 * It asks the vendor itself (`probeByokKey`) and spends no tokens. The route
 * around it is the product's, because the rate limit in front of it is.
 */
export async function checkOwnKey(
  body: unknown,
  opts: { maxModels?: number; fetchImpl?: typeof fetch } = {},
): Promise<{ status: 200 | 400; body: OwnKeyCheck }> {
  const bad = {
    status: 400 as const,
    body: { ok: false, reachable: true, message: "bad request", models: [], suggested: null },
  };
  if (!body || typeof body !== "object") return bad;
  const b = body as Record<string, unknown>;
  const vendor = typeof b.vendor === "string" ? byokVendor(b.vendor) : undefined;
  const key = typeof b.key === "string" ? b.key.trim() : "";
  if (!vendor || key.length < 8 || key.length > MAX_KEY || /\s/.test(key)) return bad;
  const probe = await probeByokKey(
    vendor.id,
    key,
    opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {},
  );
  return {
    status: 200,
    body: {
      ok: probe.ok,
      reachable: probe.status !== null,
      message: redactKeys(probe.message).slice(0, 300),
      models: probe.models.slice(0, opts.maxModels ?? 200),
      suggested: probe.suggested,
    },
  };
}
