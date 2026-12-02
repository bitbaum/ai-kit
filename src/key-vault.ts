/**
 * A person's own API key, stored encrypted and never shown back — server only.
 *
 * The app provides persistence (`KeyRecordStore`, one row per person); this
 * seals the key with AES-256-GCM (`seal.ts`) under a secret from the app's
 * environment and returns only `{ vendor, last4 }` to anything that asks. The
 * sealing context is bound to the person, so a row copied to another person's
 * record does not open.
 *
 * `open()` is for the server call that uses the key. No route should return
 * its result to a browser.
 */
import { BYOK_VENDOR_IDS, type ByokVendorId } from "./byok.js";
import { openSecret, sealSecret } from "./seal.js";

/** OpenAI-compatible vendors a person may bring a key for, unless the app narrows or widens it. */
export const DEFAULT_KEY_VENDORS: readonly ByokVendorId[] = ["openrouter", "openai"];

export interface StoredKeyRecord {
  vendor: ByokVendorId;
  /** `iv:tag:ciphertext` from `sealSecret`. */
  sealed: string;
  last4: string;
  savedAt: string;
}

/** What may be shown: never the key. */
export interface KeySummary {
  vendor: ByokVendorId;
  last4: string;
  savedAt: string;
}

/** The app's persistence: one record per person. */
export interface KeyRecordStore {
  get(actorId: string): Promise<StoredKeyRecord | null>;
  put(actorId: string, record: StoredKeyRecord): Promise<void>;
  delete(actorId: string): Promise<void>;
}

export function memoryKeyStore(): KeyRecordStore {
  const rows = new Map<string, StoredKeyRecord>();
  return {
    async get(id) {
      return rows.get(id) ?? null;
    },
    async put(id, record) {
      rows.set(id, record);
    },
    async delete(id) {
      rows.delete(id);
    },
  };
}

export class KeyRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KeyRejectedError";
  }
}

export interface KeyVaultOptions {
  store: KeyRecordStore;
  /** From the app's env, 16+ characters (`openssl rand -base64 32`). */
  secret: string | undefined;
  vendors?: readonly ByokVendorId[];
  /** Check the key with the vendor before saving (see `byok-probe`); return false to refuse. */
  verify?: (vendor: ByokVendorId, key: string) => Promise<boolean>;
  now?: () => Date;
}

export interface KeyVault {
  save(actorId: string, input: { vendor: string; key: string }): Promise<KeySummary>;
  describe(actorId: string): Promise<KeySummary | null>;
  /** The plain key, for the server call that uses it. Null when none is saved. */
  open(actorId: string): Promise<{ vendor: ByokVendorId; key: string } | null>;
  remove(actorId: string): Promise<void>;
}

const context = (actorId: string) => `byok:${actorId}`;

export function createKeyVault(options: KeyVaultOptions): KeyVault {
  const { store } = options;
  const secret = options.secret ?? "";
  if (secret.length < 16) throw new Error("A sealing secret of 16+ characters is required.");
  const vendors = options.vendors ?? DEFAULT_KEY_VENDORS;
  for (const v of vendors) {
    if (!BYOK_VENDOR_IDS.includes(v)) throw new Error(`Unknown key vendor "${v}".`);
  }
  const now = options.now ?? (() => new Date());

  const summary = (r: StoredKeyRecord): KeySummary => ({
    vendor: r.vendor,
    last4: r.last4,
    savedAt: r.savedAt,
  });

  return {
    async save(actorId, input) {
      const vendor = vendors.find((v) => v === input.vendor);
      if (!vendor) throw new KeyRejectedError("That provider is not supported.");
      const key = input.key.trim();
      if (key.length < 16 || key.length > 400 || /\s/.test(key)) {
        throw new KeyRejectedError("That does not look like an API key.");
      }
      if (options.verify && !(await options.verify(vendor, key))) {
        throw new KeyRejectedError("The provider did not accept that key.");
      }
      const record: StoredKeyRecord = {
        vendor,
        sealed: sealSecret(key, secret, context(actorId)),
        last4: key.slice(-4),
        savedAt: now().toISOString(),
      };
      await store.put(actorId, record);
      return summary(record);
    },
    async describe(actorId) {
      const r = await store.get(actorId);
      return r ? summary(r) : null;
    },
    async open(actorId) {
      const r = await store.get(actorId);
      if (!r) return null;
      return { vendor: r.vendor, key: openSecret(r.sealed, secret, context(actorId)) };
    },
    async remove(actorId) {
      await store.delete(actorId);
    },
  };
}
