import { describe, expect, it } from "vitest";
import { createKeyVault, KeyRejectedError, memoryKeyStore } from "../../src/key-vault.js";

const SECRET = "0123456789abcdef0123456789abcdef";
const KEY = "sk-or-v1-abcdefghijklmnopqrstuvwxyz-WXYZ";

describe("key vault", () => {
  it("stores the key sealed and shows back only vendor and last4", async () => {
    const store = memoryKeyStore();
    const vault = createKeyVault({ store, secret: SECRET });
    const saved = await vault.save("u1", { vendor: "openrouter", key: `  ${KEY} ` });
    expect(saved).toMatchObject({ vendor: "openrouter", last4: "WXYZ" });
    const row = await store.get("u1");
    expect(JSON.stringify(row)).not.toContain(KEY);
    expect(JSON.stringify(await vault.describe("u1"))).not.toContain(KEY);
    expect(await vault.open("u1")).toEqual({ vendor: "openrouter", key: KEY });
  });

  it("a row copied to another person does not open", async () => {
    const store = memoryKeyStore();
    const vault = createKeyVault({ store, secret: SECRET });
    await vault.save("u1", { vendor: "openai", key: KEY });
    await store.put("u2", (await store.get("u1"))!);
    await expect(vault.open("u2")).rejects.toThrow();
  });

  it("refuses a wrong secret, a short secret, an unknown vendor, a junk key", async () => {
    const store = memoryKeyStore();
    const vault = createKeyVault({ store, secret: SECRET });
    await vault.save("u1", { vendor: "openai", key: KEY });
    const other = createKeyVault({ store, secret: "another-secret-another-secret!!" });
    await expect(other.open("u1")).rejects.toThrow();
    expect(() => createKeyVault({ store, secret: "short" })).toThrow();
    expect(() => createKeyVault({ store, secret: undefined })).toThrow();
    await expect(vault.save("u1", { vendor: "groq", key: KEY })).rejects.toBeInstanceOf(
      KeyRejectedError,
    );
    await expect(
      vault.save("u1", { vendor: "openai", key: "has space in it 1234567890" }),
    ).rejects.toBeInstanceOf(KeyRejectedError);
    await expect(vault.save("u1", { vendor: "openai", key: "short" })).rejects.toBeInstanceOf(
      KeyRejectedError,
    );
  });

  it("can verify with the vendor first, and removes", async () => {
    const vault = createKeyVault({
      store: memoryKeyStore(),
      secret: SECRET,
      verify: async () => false,
    });
    await expect(vault.save("u1", { vendor: "openai", key: KEY })).rejects.toBeInstanceOf(
      KeyRejectedError,
    );
    const v2 = createKeyVault({ store: memoryKeyStore(), secret: SECRET });
    await v2.save("u1", { vendor: "openai", key: KEY });
    await v2.remove("u1");
    expect(await v2.describe("u1")).toBeNull();
    expect(await v2.open("u1")).toBeNull();
  });
});
