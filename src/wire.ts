/**
 * What a vendor's own API accepts on the wire, where it differs from the
 * names and fields everyone else uses.
 *
 * Found on Loki's first real Anthropic key (2026-12-07): its Auto listed the
 * key's models from OpenRouter's catalogue, which writes a version with a dot,
 * and Anthropic's API answered the dotted spelling with a 404 that suggested
 * the dashed one; the dashed id was then refused for carrying `temperature`
 * ("deprecated for this model"). Every Claude turn fell through to another
 * vendor. Both rules live here once, so no app learns them twice.
 */

/** Per vendor: an id written OpenRouter's way → the id its own API answers to. */
const WIRE_ID: Readonly<Record<string, (model: string) => string>> = {
  // Dotted catalogue versions become the dashed versions accepted by the vendor.
  // Dated snapshots and ids already dashed are unchanged.
  anthropic: (model) => model.replace(/(\d)\.(\d)/g, "$1-$2"),
};

/** The id `vendor`'s own API answers to. Other vendors' ids pass through untouched. */
export function wireModelId(vendor: string, model: string): string {
  return WIRE_ID[vendor]?.(model) ?? model;
}

/** A refusal that names a sampling parameter rather than the request. */
export const SAMPLING_REFUSED = /\b(temperature|top_p|top_k)\b/i;

/**
 * Whether a vendor's answer refuses a sampling parameter the request sent.
 * The caller then asks the SAME link once more without it — a refused
 * `temperature` is a fact about the field, not about the model or the key.
 */
export function refusesSampling(status: number, body: string): boolean {
  return status === 400 && SAMPLING_REFUSED.test(body);
}
