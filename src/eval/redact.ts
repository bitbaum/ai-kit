/**
 * Keep an Anthropic key out of every string the eval runner shows or writes.
 *
 * Any `sk-ant-…` shaped text is replaced, and so is the exact value of each
 * key the runner loaded (`rememberSecret`), whatever its shape.
 */
const secrets = new Set<string>();

/** Register a loaded key so `redact` removes it even when it is not `sk-ant-` shaped. */
export function rememberSecret(value: string): void {
  if (value.length >= 8) secrets.add(value);
}

/** `text` with every key-shaped run and every remembered key replaced by `[redacted]`. */
export function redact(text: string): string {
  let out = text.replace(/sk-ant-[A-Za-z0-9_-]+/g, "[redacted]");
  for (const s of secrets) out = out.split(s).join("[redacted]");
  return out;
}

/** An error's message, redacted; never its stack. */
export function errorText(error: unknown): string {
  const message =
    error instanceof Error ? `${error.name}: ${error.message}` : String(error ?? "unknown error");
  return redact(message);
}
