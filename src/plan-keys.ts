/**
 * A paid plan's model use, on a key the VENDOR caps — never a counter an app keeps.
 *
 * WHY. `chooseChain`'s `plan` links run on the product's own key: correct
 * about whose money a call spends, but nothing stops one reader's plan from
 * spending another's share, or a bug from spending past what was sold. The
 * owner's rule (2026-12-07): charge from day one and never be billed for a
 * runaway model. So each paid pass gets its OWN OpenRouter key, created
 * through OpenRouter's management API with `limit` = what the pass includes
 * (USD at list price) and `expires_at` = the pass's end. OpenRouter refuses
 * every call past either. The account behind the keys is prepaid with auto
 * top-up off, so the most any month can cost is the balance loaded.
 *
 * - A lifetime limit, never `limit_reset: "monthly"`: OpenRouter resets on the
 *   CALENDAR month and a pass runs from its payment, so a pass bought on the
 *   20th would get a second allowance on the 1st.
 * - A new key per pass: OpenRouter cannot move a key's `expires_at` (its PATCH
 *   takes limit, disabled and name). Retire the older key; carry over what
 *   was left by adding it to the new limit.
 * - Names carry the app: one OpenRouter account serves several apps, and one
 *   app retiring a person's keys must never touch another app's.
 *
 * Nothing here holds a key or reads `process.env` unless passed one. Without
 * the management key every call answers `not-configured` and nothing paid runs.
 *
 * `planChain` turns the reader's key into `chooseChain`'s `plan` links;
 * `claudeCodeGatewayEnv` lets a coding agent run on the same capped key.
 */
import { wireModelId } from "./wire.js";
import type { Env, Link, Provider } from "./chain.js";

const KEYS_API = "https://openrouter.ai/api/v1/keys";
const KEY_API = "https://openrouter.ai/api/v1/key";
const CREDITS_API = "https://openrouter.ai/api/v1/credits";
const OPENROUTER_BASE = "https://openrouter.ai/api/v1";
/** OpenRouter's Anthropic-compatible endpoint: no `/v1` — Claude Code appends `/v1/messages`. */
export const OPENROUTER_ANTHROPIC_BASE = "https://openrouter.ai/api";
const TIMEOUT_MS = 10_000;
/** The env name `planChain` puts the reader's key under. Never a deployment's own key name. */
export const PLAN_KEY_ENV = "AI_KIT_PLAN_KEY";

type Fetch = typeof fetch;

export interface PlanKeyConfig {
  /** The OpenRouter management key (`sk-or-…`), from the deployment's env. Null = not set up. */
  managementKey: string | null | undefined;
  /** Short app name for key names, e.g. "loki", "heidi". Lowercase letters, digits, dashes. */
  app: string;
  fetchImpl?: Fetch;
}

export type PlanKeyOutcome =
  | { ok: true; key: string; hash: string; limitUsd: number }
  | { ok: false; reason: "not-configured" | "no-allowance" | "vendor"; detail: string };

/** Every key of one reader in one app shares this prefix. */
export function planKeyPrefix(app: string, userId: string): string {
  return `${app}-plan:${userId}:`;
}

async function call(
  fetchImpl: Fetch,
  url: string,
  token: string,
  init: { method: string; body?: unknown },
): Promise<{ ok: boolean; status: number; json: Record<string, unknown> | null }> {
  const res = await fetchImpl(url, {
    method: init.method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  return { ok: res.ok, status: res.status, json };
}

function vendorWords(json: Record<string, unknown> | null, status: number): string {
  const err = json?.error as { message?: unknown } | undefined;
  return typeof err?.message === "string" ? err.message : `OpenRouter answered ${status}.`;
}

const token = (cfg: PlanKeyConfig) => cfg.managementKey?.trim() || null;

/** Create the key for one paid pass. No allowance → no key and no call. */
export async function createPlanKey(
  cfg: PlanKeyConfig,
  input: { userId: string; grantId: string; limitUsd: number; expiresAt: Date },
): Promise<PlanKeyOutcome> {
  const t = token(cfg);
  if (!t) return { ok: false, reason: "not-configured", detail: "No OpenRouter management key." };
  if (!(input.limitUsd > 0)) {
    return { ok: false, reason: "no-allowance", detail: "This plan includes no model use." };
  }
  const r = await call(cfg.fetchImpl ?? fetch, KEYS_API, t, {
    method: "POST",
    body: {
      name: `${planKeyPrefix(cfg.app, input.userId)}${input.grantId}`,
      limit: Math.round(input.limitUsd * 100) / 100,
      limit_reset: null,
      include_byok_in_limit: true,
      expires_at: input.expiresAt.toISOString(),
    },
  }).catch(() => null);
  if (!r) return { ok: false, reason: "vendor", detail: "OpenRouter could not be reached." };
  const data = r.json?.data as { hash?: unknown; limit?: unknown } | undefined;
  const key = r.json?.key;
  if (!r.ok || typeof key !== "string" || typeof data?.hash !== "string") {
    return { ok: false, reason: "vendor", detail: vendorWords(r.json, r.status) };
  }
  return {
    ok: true,
    key,
    hash: data.hash,
    limitUsd: typeof data.limit === "number" ? data.limit : input.limitUsd,
  };
}

/** One page of the account's keys (live ones only). */
type KeyRow = {
  name?: unknown;
  hash?: unknown;
  disabled?: unknown;
  limit_remaining?: unknown;
};
async function listKeys(cfg: PlanKeyConfig, t: string): Promise<KeyRow[] | { error: string }> {
  const out: KeyRow[] = [];
  for (let offset = 0; offset < 10_000; offset += 100) {
    const r = await call(cfg.fetchImpl ?? fetch, `${KEYS_API}?offset=${offset}`, t, {
      method: "GET",
    });
    if (!r.ok) return { error: vendorWords(r.json, r.status) };
    const rows = (Array.isArray(r.json?.data) ? r.json.data : []) as KeyRow[];
    out.push(...rows);
    if (rows.length < 100) break;
  }
  return out;
}

/**
 * Switch off this reader's keys in this app except `keepHash`: the older key
 * after a renewal, or all of them when a pass lapses (`keepHash` null).
 */
export async function retirePlanKeys(
  cfg: PlanKeyConfig,
  userId: string,
  keepHash: string | null,
): Promise<{ retired: number } | { error: string }> {
  const t = token(cfg);
  if (!t) return { retired: 0 };
  const rows = await listKeys(cfg, t);
  if ("error" in rows) return rows;
  const prefix = planKeyPrefix(cfg.app, userId);
  let retired = 0;
  for (const row of rows) {
    if (typeof row.name !== "string" || !row.name.startsWith(prefix)) continue;
    if (typeof row.hash !== "string" || row.hash === keepHash || row.disabled === true) continue;
    const off = await call(cfg.fetchImpl ?? fetch, `${KEYS_API}/${row.hash}`, t, {
      method: "PATCH",
      body: { disabled: true },
    });
    if (!off.ok) return { error: vendorWords(off.json, off.status) };
    retired++;
  }
  return { retired };
}

/** What is left on a reader's plan key, as OpenRouter counts it — the meter cannot drift from the cap. */
export async function planKeyRemaining(
  key: string,
  fetchImpl: Fetch = fetch,
): Promise<{ limitUsd: number; remainingUsd: number; expiresAt: string | null } | null> {
  const r = await call(fetchImpl, KEY_API, key, { method: "GET" }).catch(() => null);
  const d = r?.ok ? (r.json?.data as Record<string, unknown> | undefined) : undefined;
  if (typeof d?.limit !== "number" || typeof d.limit_remaining !== "number") return null;
  return {
    limitUsd: d.limit,
    remainingUsd: Math.max(0, d.limit_remaining),
    expiresAt: typeof d.expires_at === "string" ? d.expires_at : null,
  };
}

/**
 * Does the prepaid balance cover every live plan key across ALL apps?
 *
 * A pass sold beyond the balance would be refused before its own limit — the
 * reader shortchanged. Apps call this after creating a key and alert the
 * owner when `short` is above zero, so the balance is topped up before anyone
 * notices. Reads the balance with the management key.
 */
export async function planFunding(
  cfg: PlanKeyConfig,
): Promise<{ balanceUsd: number; promisedUsd: number; shortUsd: number } | { error: string }> {
  const t = token(cfg);
  if (!t) return { error: "No OpenRouter management key." };
  const credits = await call(cfg.fetchImpl ?? fetch, CREDITS_API, t, { method: "GET" }).catch(
    () => null,
  );
  const d = credits?.ok ? (credits.json?.data as Record<string, unknown> | undefined) : undefined;
  if (typeof d?.total_credits !== "number" || typeof d.total_usage !== "number") {
    return {
      error: credits ? vendorWords(credits.json, credits.status) : "OpenRouter unreachable.",
    };
  }
  const rows = await listKeys(cfg, t);
  if ("error" in rows) return rows;
  const promised = rows
    .filter((r) => typeof r.name === "string" && /-plan:/.test(r.name) && r.disabled !== true)
    .reduce((n, r) => n + (typeof r.limit_remaining === "number" ? r.limit_remaining : 0), 0);
  const balance = d.total_credits - d.total_usage;
  const round = (n: number) => Math.round(n * 100) / 100;
  return {
    balanceUsd: round(balance),
    promisedUsd: round(promised),
    shortUsd: round(Math.max(0, promised - balance)),
  };
}

/**
 * The reader's plan key as `chooseChain`'s `plan` links: the models the plan
 * buys, strongest first, all on that one capped key. Pass `env` along with the
 * chain to `complete()` — the key lives only there, never in the deployment's.
 */
export function planChain(
  key: string,
  models: readonly string[],
  site?: { url: string; title: string },
): { chain: Link[]; env: Env; extraHeaders?: Record<string, string> } {
  const provider: Provider = {
    id: "openrouter",
    baseUrl: OPENROUTER_BASE,
    keyEnv: PLAN_KEY_ENV,
    models: [...models],
    // Paid, but metered by the vendor on this reader's own capped key: not a
    // free-tier link, and nothing a fair share should count.
    paid: true,
    byok: true,
    dailyTokens: 0,
    routed: true,
  };
  return {
    chain: models.map((model) => ({ provider, model: wireModelId("openrouter", model) })),
    env: { [PLAN_KEY_ENV]: key },
    ...(site ? { extraHeaders: { "HTTP-Referer": site.url, "X-Title": site.title } } : {}),
  };
}

/**
 * Environment for a coding agent (Claude Code) to run on an OpenRouter key:
 * the gateway URL, the key as a bearer token, and the direct Anthropic
 * variable EMPTY so the agent never falls back to its own login. Any other
 * key is passed as a plain Anthropic key — which nothing caps.
 */
export function claudeCodeGatewayEnv(key: string | null | undefined): Record<string, string> {
  const k = key?.trim();
  if (!k) return {};
  if (k.startsWith("sk-or-")) {
    return {
      ANTHROPIC_BASE_URL: OPENROUTER_ANTHROPIC_BASE,
      ANTHROPIC_AUTH_TOKEN: k,
      ANTHROPIC_API_KEY: "",
    };
  }
  return { ANTHROPIC_API_KEY: k };
}
