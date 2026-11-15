/**
 * What a paid model costs, per million tokens, read from the vendor's own page.
 *
 * The owner, 2026-11-15: "how much has been used … be absolute master of
 * everything AI that we use". The usage log counts calls and tokens; this
 * turns the tokens of a PAID call into dollars, so the fleet card can say
 * "about $0.01 today at OpenAI" instead of "42 calls".
 *
 * Every row names the page it was read from and when. A price that is not
 * here is not guessed: the call is counted as "unpriced" and the card says
 * so. Free vendors (Groq's free tier, OpenRouter `:free`) and a person's own
 * key are never priced here; they are not the server's bill.
 *
 * Long-context tiers (xAI ≥200k prompt tokens, Gemini Pro >200k) are not
 * modelled: the fleet's calls are far below them, and a figure that is an
 * estimate says so where it is shown.
 */
export interface ModelPrice {
  provider: string;
  model: string;
  /** USD per 1M input tokens. */
  input: number;
  /** USD per 1M output tokens; 0 where the model has no output (embeddings). */
  output: number;
  source: string;
  /** The day the page was read, YYYY-MM-DD. */
  read: string;
}

const OPENAI = "https://developers.openai.com/api/docs/pricing";
const XAI = "https://docs.x.ai/docs/models";
const GOOGLE = "https://aistudio.google.com/docs/pricing";
const ANTHROPIC = "https://platform.claude.com/docs/en/about-claude/pricing";
const READ = "2026-11-15";

const row =
  (provider: string, source: string) =>
  (model: string, input: number, output: number): ModelPrice => ({
    provider,
    model,
    input,
    output,
    source,
    read: READ,
  });

const openai = row("openai", OPENAI);
const xai = row("xai", XAI);
const google = row("google", GOOGLE);
const anthropic = row("anthropic", ANTHROPIC);

export const PRICE_LIST: readonly ModelPrice[] = [
  openai("text-embedding-3-small", 0.02, 0),
  xai("grok-4.7", 2, 6),
  xai("grok-4.6", 2, 6),
  xai("grok-4.5", 2, 6),
  xai("grok-4.3", 1.25, 2.5),
  xai("grok-build-0.1", 1, 2),
  // Gemini: the paid Standard tier as shown through 2026; the page lists rises
  // for 2026-12-01 (4-carbon, 4-argon) and 2027-01-01 (3.8 and 3.6 Flash).
  google("gemini-3.8-flash", 0.75, 3.75),
  google("gemini-3.6-flash", 0.75, 3.75),
  google("gemini-4-carbon", 2, 10),
  google("gemini-4-argon", 2, 10),
  google("gemini-4-hydrogen", 1.5, 7.5),
  google("gemini-3.1-pro-preview", 2, 12),
  anthropic("claude-fable-5-2", 8, 40),
  anthropic("claude-opus-5-5", 4, 20),
  anthropic("claude-sonnet-5-5", 2, 10),
  anthropic("claude-haiku-5-5", 0.1, 0.5),
];

/** The price of `model` at `provider`, matching a vendor prefix ("x-ai/grok-4.7") too. */
export function priceOf(provider: string, model: string): ModelPrice | null {
  const bare = model.includes("/") ? model.slice(model.lastIndexOf("/") + 1) : model;
  return (
    PRICE_LIST.find((p) => p.provider === provider && (p.model === model || p.model === bare)) ??
    null
  );
}

/** Dollars for one call's tokens, or null when the model has no price here. */
export function costOf(
  provider: string,
  model: string,
  inputTokens = 0,
  outputTokens = 0,
): number | null {
  const p = priceOf(provider, model);
  if (!p) return null;
  return (Math.max(0, inputTokens) * p.input + Math.max(0, outputTokens) * p.output) / 1_000_000;
}
