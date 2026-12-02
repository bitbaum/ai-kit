/**
 * A person's monthly AI allowance, counted in Swiss francs — never tokens.
 *
 * Lifted from Heidi's per-person `usage_meter` (a count per actor, kind and
 * period) and made generic: the meter counts what a call COSTS us, in
 * micro-CHF (integers, so nothing drifts), against the allowance the person's
 * plan includes. A person sees a percentage and a reset date, never a token
 * count.
 *
 * THE RULES THIS MODULE KEEPS
 *
 * - Never bill extra. There is no overage anywhere: at 100% the next answer
 *   comes from the free model and the person is offered ONE button.
 * - A person's own key is not our bill: its calls are never counted and never
 *   capped (`ownKey: true`).
 * - A model with no price here is not enabled: an unpriced call would count as
 *   zero, which is the same as no cap.
 * - No strong model is on unless the app lists it in `enabledModels`.
 *
 * Pure data and pure functions plus a store interface the app implements
 * (Heidi's table: actor_id, kind = "chf", period, amount = micro-CHF). Safe to
 * import from a browser bundle.
 */

/** What one model costs, in US dollars per million tokens, and where that was read. */
export interface ModelRate {
  model: string;
  /** USD per 1M input tokens. */
  inputUsdPerM: number;
  /** USD per 1M output tokens. */
  outputUsdPerM: number;
  source: string;
}

/**
 * The price table. One row, on purpose: the only model enabled by default.
 * Add a row to price another model; it still stays off until `enabledModels`
 * names it.
 */
export const ALLOWANCE_RATES: readonly ModelRate[] = [
  {
    model: "openai/gpt-oss-120b",
    inputUsdPerM: 0.33,
    outputUsdPerM: 0.71,
    source: "set by the owner, 2026-12-02",
  },
];

export const DEFAULT_PAID_MODEL = "openai/gpt-oss-120b";

const MICRO = 1_000_000;

export interface AllowancePlan {
  /** What the plan includes per period, in CHF. 0 (or absent plan): no paid route. */
  allowanceChf: number;
}

export interface AllowanceConfig {
  /** CHF per US dollar. Required: the kit does not guess an exchange rate. */
  usdToChf: number;
  /** Plan id → what it includes. A plan that is not listed gets nothing paid. */
  plans: Readonly<Record<string, AllowancePlan>>;
  /** Models that may be called on the platform's key. Default: only `DEFAULT_PAID_MODEL`. */
  enabledModels?: readonly string[];
  /** The model paid calls use when none (or a disabled one) is asked for. */
  paidModel?: string;
  /** Replaces `ALLOWANCE_RATES`. */
  rates?: readonly ModelRate[];
  /**
   * Billing periods start on this moment's day-of-month each month. Absent:
   * the calendar month, UTC. A person's pass anchors it to the day they paid.
   */
  anchor?: (actorId: string) => Date | null | undefined;
}

/** Micro-CHF for one call's tokens, rounded UP, or null when the model has no price. */
export function costMicroChf(
  model: string,
  inputTokens: number,
  outputTokens: number,
  config: Pick<AllowanceConfig, "usdToChf" | "rates">,
): number | null {
  const rate = (config.rates ?? ALLOWANCE_RATES).find((r) => r.model === model);
  if (!rate) return null;
  const microUsd =
    Math.max(0, inputTokens) * rate.inputUsdPerM + Math.max(0, outputTokens) * rate.outputUsdPerM;
  return Math.ceil(microUsd * config.usdToChf);
}

export interface Period {
  /** Stable id to count under, e.g. `2026-12-02` (the period's first day, UTC). */
  id: string;
  startsAt: string;
  /** When the count starts again. */
  resetsAt: string;
}

function monthStart(year: number, month: number, day: number): Date {
  // Day 29-31 would skip short months; clamp to 28 so every month has the day.
  return new Date(Date.UTC(year, month, Math.min(day, 28)));
}

/** The period `now` falls in: the calendar month UTC, or months counted from `anchor`'s day. */
export function periodOf(now: Date, anchor?: Date | null): Period {
  const day = anchor ? anchor.getUTCDate() : 1;
  const year = now.getUTCFullYear();
  let month = now.getUTCMonth();
  let start = monthStart(year, month, day);
  if (start.getTime() > now.getTime()) {
    month -= 1;
    start = monthStart(year, month, day);
  }
  const end = monthStart(year, month + 1, day);
  return {
    id: start.toISOString().slice(0, 10),
    startsAt: start.toISOString(),
    resetsAt: end.toISOString(),
  };
}

/** Where the app keeps the count. `add` must be atomic (an upsert that increments). */
export interface UsageStore {
  get(actorId: string, periodId: string): Promise<number>;
  /** Add micro-CHF; returns the new total. */
  add(actorId: string, periodId: string, microChf: number): Promise<number>;
}

export function memoryUsageStore(): UsageStore {
  const counts = new Map<string, number>();
  const key = (a: string, p: string) => `${a}\u0000${p}`;
  return {
    async get(a, p) {
      return counts.get(key(a, p)) ?? 0;
    },
    async add(a, p, micro) {
      const next = (counts.get(key(a, p)) ?? 0) + micro;
      counts.set(key(a, p), next);
      return next;
    },
  };
}

export type AllowanceLevel = "ok" | "notice80" | "over";

export interface AllowanceStatus {
  planId: string;
  /** False on a plan with no paid allowance (Free): nothing to show a bar for. */
  paid: boolean;
  /** Whole percent used, 0 or more. */
  percent: number;
  level: AllowanceLevel;
  /** ISO date when the allowance starts again. */
  resetsAt: string;
}

export const NOTICE_AT_PERCENT = 80;

export function levelFor(percent: number): AllowanceLevel {
  if (percent >= 100) return "over";
  if (percent >= NOTICE_AT_PERCENT) return "notice80";
  return "ok";
}

/** What the person is told when a call did not use the plan, and the ONE thing offered. */
export interface Fallback {
  reason: "over-allowance" | "no-plan" | "provider-limit" | "key-rejected";
  action: "update-key" | "get-plan";
}

export type RouteDecision =
  { route: "own-key" } | { route: "plan"; model: string } | { route: "free"; fallback: Fallback };

/** The HTTP status of a failed call, from whatever the error carries. */
export function statusOf(error: unknown): number | null {
  const e = error as { status?: unknown; statusCode?: unknown; response?: { status?: unknown } };
  for (const v of [e?.status, e?.statusCode, e?.response?.status]) {
    if (typeof v === "number") return v;
  }
  return null;
}

export interface Meter {
  config: AllowanceConfig;
  isEnabled(model: string): boolean;
  status(actorId: string, planId: string, now?: Date): Promise<AllowanceStatus>;
  decide(opts: {
    actorId: string;
    planId: string;
    ownKey?: boolean;
    model?: string;
    now?: Date;
  }): Promise<RouteDecision>;
  /** Count a served platform call. Returns micro-CHF added; null when the model has no price. */
  record(opts: {
    actorId: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    now?: Date;
  }): Promise<number | null>;
}

export function createMeter(config: AllowanceConfig, store: UsageStore): Meter {
  if (!(config.usdToChf > 0)) throw new Error("usdToChf must be a positive number.");
  const rates = config.rates ?? ALLOWANCE_RATES;
  const enabled = new Set(config.enabledModels ?? [DEFAULT_PAID_MODEL]);
  const isEnabled = (model: string) => enabled.has(model) && rates.some((r) => r.model === model);
  const paidModel = config.paidModel ?? DEFAULT_PAID_MODEL;
  if (!isEnabled(paidModel)) {
    throw new Error(`The paid model "${paidModel}" must be priced and enabled.`);
  }
  const periodFor = (actorId: string, now: Date) => periodOf(now, config.anchor?.(actorId) ?? null);

  async function status(actorId: string, planId: string, now = new Date()) {
    const period = periodFor(actorId, now);
    const allowance = config.plans[planId]?.allowanceChf ?? 0;
    if (!(allowance > 0)) {
      return { planId, paid: false, percent: 0, level: "ok", resetsAt: period.resetsAt } as const;
    }
    const used = await store.get(actorId, period.id);
    const percent = Math.floor((used * 100) / (allowance * MICRO));
    return { planId, paid: true, percent, level: levelFor(percent), resetsAt: period.resetsAt };
  }

  return {
    config,
    isEnabled,
    status,
    async decide({ actorId, planId, ownKey, model, now }) {
      if (ownKey) return { route: "own-key" };
      const s = await status(actorId, planId, now);
      if (!s.paid) {
        return { route: "free", fallback: { reason: "no-plan", action: "get-plan" } };
      }
      if (s.level === "over") {
        return { route: "free", fallback: { reason: "over-allowance", action: "get-plan" } };
      }
      return { route: "plan", model: model && isEnabled(model) ? model : paidModel };
    },
    async record({ actorId, model, inputTokens, outputTokens, now = new Date() }) {
      const micro = costMicroChf(model, inputTokens, outputTokens, { ...config, rates });
      if (micro === null) return null;
      await store.add(actorId, periodFor(actorId, now).id, micro);
      return micro;
    },
  };
}

export interface PaidResult<T> {
  result: T;
  model: string;
  inputTokens: number;
  outputTokens: number;
}

export interface RoutedAnswer<T> {
  result: T;
  route: "own-key" | "plan" | "free";
  /** Set when the answer came from the free model instead of what was asked for. */
  fallback: Fallback | null;
}

/**
 * Answer one request on the right route.
 *
 * - own key: `own()` runs, nothing is counted. A 401/402/403/429 from the
 *   vendor answers from the free model and offers "Update key".
 * - plan: `paid(model)` runs and its tokens are counted. A 402/429 from the
 *   provider answers from the free model and offers "Get a plan".
 * - over 100%, or no paid plan: `free()` runs and "Get a plan" is offered.
 *
 * Any other error is rethrown: only limits and money problems fall back.
 */
export async function routeCall<T>(opts: {
  meter: Meter;
  actorId: string;
  planId: string;
  /** Present when the person has saved a key of their own. */
  own?: (() => Promise<T>) | null;
  paid: (model: string) => Promise<PaidResult<T>>;
  free: () => Promise<T>;
  model?: string;
  now?: Date;
}): Promise<RoutedAnswer<T>> {
  const { meter, actorId, planId } = opts;
  const decision = await meter.decide({
    actorId,
    planId,
    ownKey: Boolean(opts.own),
    model: opts.model,
    now: opts.now,
  });
  if (decision.route === "free") {
    return { result: await opts.free(), route: "free", fallback: decision.fallback };
  }
  if (decision.route === "own-key") {
    try {
      return { result: await opts.own!(), route: "own-key", fallback: null };
    } catch (error) {
      const status = statusOf(error);
      if (status === 401 || status === 402 || status === 403 || status === 429) {
        return {
          result: await opts.free(),
          route: "free",
          fallback: { reason: "key-rejected", action: "update-key" },
        };
      }
      throw error;
    }
  }
  try {
    const out = await opts.paid(decision.model);
    await meter.record({
      actorId,
      model: out.model,
      inputTokens: out.inputTokens,
      outputTokens: out.outputTokens,
      now: opts.now,
    });
    return { result: out.result, route: "plan", fallback: null };
  } catch (error) {
    const status = statusOf(error);
    if (status === 402 || status === 429) {
      return {
        result: await opts.free(),
        route: "free",
        fallback: { reason: "provider-limit", action: "get-plan" },
      };
    }
    throw error;
  }
}
