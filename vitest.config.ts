import { defineConfig } from "vitest/config";

// The existing suite is `node --test` over test/*.test.js; vitest owns test/vitest only.
export default defineConfig({
  test: { include: ["test/vitest/**/*.test.{ts,tsx}"] },
});
