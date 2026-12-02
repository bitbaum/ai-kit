import { describe, expect, it } from "vitest";
import {
  ALLOWANCE_RATES,
  costMicroChf,
  createMeter,
  memoryUsageStore,
  periodOf,
  routeCall,
  statusOf,
  type AllowanceConfig,
} from "../../src/allowance.js";

const config: AllowanceConfig = {
  usdToChf: 0.8,
  plans: { free: { allowanceChf: 0 }, pro: { allowanceChf: 1 } },
};
const NOW = new Date("2026-12-10T12:00:00Z");

describe("price table", () => {
  it("prices gpt-oss-120b at $0.33 in / $0.71 out per 1M and nothing strong", () => {
    expect(ALLOWANCE_RATES).toHaveLength(1);
    expect(ALLOWANCE_RATES[0]).toMatchObject({
      model: "openai/gpt-oss-120b",
      inputUsdPerM: 0.33,
      outputUsdPerM: 0.71,
    });
  });
  it("costs a call in micro-CHF, rounded up, null for an unpriced model", () => {
    // 1M in + 1M out = $1.04 -> CHF 0.832
    expect(costMicroChf("openai/gpt-oss-120b", 1_000_000, 1_000_000, config)).toBe(832_000);
    expect(costMicroChf("openai/gpt-oss-120b", 1, 0, config)).toBe(1);
    expect(costMicroChf("some/strong-model", 10, 10, config)).toBeNull();
  });
});

describe("period", () => {
  it("is the UTC calendar month by default", () => {
    expect(periodOf(NOW)).toEqual({
      id: "2026-12-01",
      startsAt: "2026-12-01T00:00:00.000Z",
      resetsAt: "2027-01-01T00:00:00.000Z",
    });
  });
  it("counts from the day the person paid", () => {
    expect(periodOf(NOW, new Date("2026-10-15T08:00:00Z")).resetsAt).toBe(
      "2026-12-15T00:00:00.000Z",
    );
    expect(periodOf(new Date("2026-12-20T00:00:00Z"), new Date("2026-10-15T08:00:00Z")).id).toBe(
      "2026-12-15",
    );
    expect(periodOf(new Date("2026-12-31T00:00:00Z"), new Date("2026-01-31T00:00:00Z")).id).toBe(
      "2026-12-28",
    );
  });
});

describe("meter", () => {
  it("rejects a missing exchange rate and a disabled paid model", () => {
    expect(() => createMeter({ ...config, usdToChf: 0 }, memoryUsageStore())).toThrow();
    expect(() => createMeter({ ...config, enabledModels: [] }, memoryUsageStore())).toThrow();
  });

  it("only enables priced, listed models: a strong model stays off", () => {
    const meter = createMeter(
      {
        ...config,
        rates: [
          ...ALLOWANCE_RATES,
          { model: "x/strong", inputUsdPerM: 5, outputUsdPerM: 15, source: "test" },
        ],
      },
      memoryUsageStore(),
    );
    expect(meter.isEnabled("openai/gpt-oss-120b")).toBe(true);
    expect(meter.isEnabled("x/strong")).toBe(false);
  });

  it("reports percent, the 80% and 100% levels and the reset date", async () => {
    const meter = createMeter(config, memoryUsageStore());
    const record = (micro: number) =>
      meter.record({
        actorId: "a",
        model: "openai/gpt-oss-120b",
        // 1 token in at 0.33 USD/M * 0.8 = 0.264 micro-CHF; use output-free big calls instead
        inputTokens: Math.round(micro / 0.264),
        outputTokens: 0,
        now: NOW,
      });
    expect(await meter.status("a", "pro", NOW)).toMatchObject({
      percent: 0,
      level: "ok",
      paid: true,
    });
    await record(790_000);
    expect(await meter.status("a", "pro", NOW)).toMatchObject({ percent: 79, level: "ok" });
    await record(20_000);
    const s = await meter.status("a", "pro", NOW);
    expect(s.level).toBe("notice80");
    expect(s.resetsAt).toBe("2027-01-01T00:00:00.000Z");
    await record(200_000);
    expect((await meter.status("a", "pro", NOW)).level).toBe("over");
    // a new month starts at zero
    expect((await meter.status("a", "pro", new Date("2027-01-02T00:00:00Z"))).percent).toBe(0);
  });

  it("free plan has no paid bar", async () => {
    const meter = createMeter(config, memoryUsageStore());
    expect((await meter.status("a", "free", NOW)).paid).toBe(false);
    expect((await meter.status("a", "nonexistent", NOW)).paid).toBe(false);
  });
});

describe("routeCall", () => {
  const paidOk = async (model: string) => ({
    result: `paid:${model}`,
    model,
    inputTokens: 1000,
    outputTokens: 1000,
  });
  const free = async () => "free";
  const http = (status: number) => Object.assign(new Error("x"), { status });

  it("uses the plan and counts the call", async () => {
    const store = memoryUsageStore();
    const meter = createMeter(config, store);
    const out = await routeCall({
      meter,
      actorId: "a",
      planId: "pro",
      paid: paidOk,
      free,
      now: NOW,
    });
    expect(out).toEqual({ result: "paid:openai/gpt-oss-120b", route: "plan", fallback: null });
    expect(await store.get("a", "2026-12-01")).toBeGreaterThan(0);
  });

  it("asks for a disabled model and gets the default paid one", async () => {
    const meter = createMeter(config, memoryUsageStore());
    const out = await routeCall({
      meter,
      actorId: "a",
      planId: "pro",
      model: "x/strong",
      paid: paidOk,
      free,
      now: NOW,
    });
    expect(out.result).toBe("paid:openai/gpt-oss-120b");
  });

  it("goes free past 100% with one 'get-plan' action and never calls the paid model", async () => {
    const store = memoryUsageStore();
    await store.add("a", "2026-12-01", 1_000_000);
    const meter = createMeter(config, store);
    let called = false;
    const out = await routeCall({
      meter,
      actorId: "a",
      planId: "pro",
      free,
      now: NOW,
      paid: async (m) => {
        called = true;
        return paidOk(m);
      },
    });
    expect(called).toBe(false);
    expect(out).toMatchObject({
      route: "free",
      fallback: { reason: "over-allowance", action: "get-plan" },
    });
  });

  it("the free plan answers free and offers a plan", async () => {
    const meter = createMeter(config, memoryUsageStore());
    const out = await routeCall({
      meter,
      actorId: "a",
      planId: "free",
      paid: paidOk,
      free,
      now: NOW,
    });
    expect(out.fallback).toEqual({ reason: "no-plan", action: "get-plan" });
  });

  it.each([402, 429])(
    "a %i from the platform provider falls back to free, offers a plan",
    async (code) => {
      const meter = createMeter(config, memoryUsageStore());
      const out = await routeCall({
        meter,
        actorId: "a",
        planId: "pro",
        free,
        now: NOW,
        paid: async () => {
          throw http(code);
        },
      });
      expect(out).toMatchObject({
        route: "free",
        fallback: { reason: "provider-limit", action: "get-plan" },
      });
    },
  );

  it("other errors are not swallowed", async () => {
    const meter = createMeter(config, memoryUsageStore());
    await expect(
      routeCall({
        meter,
        actorId: "a",
        planId: "pro",
        free,
        now: NOW,
        paid: async () => {
          throw http(500);
        },
      }),
    ).rejects.toThrow();
  });

  it("an own key skips the caps and the count, even past 100%", async () => {
    const store = memoryUsageStore();
    await store.add("a", "2026-12-01", 5_000_000);
    const meter = createMeter(config, store);
    const out = await routeCall({
      meter,
      actorId: "a",
      planId: "pro",
      free,
      paid: paidOk,
      now: NOW,
      own: async () => "own",
    });
    expect(out).toEqual({ result: "own", route: "own-key", fallback: null });
    expect(await store.get("a", "2026-12-01")).toBe(5_000_000);
  });

  it.each([401, 402, 429])(
    "a %i on the own key falls back free and offers 'update-key'",
    async (code) => {
      const meter = createMeter(config, memoryUsageStore());
      const out = await routeCall({
        meter,
        actorId: "a",
        planId: "pro",
        free,
        paid: paidOk,
        now: NOW,
        own: async () => {
          throw http(code);
        },
      });
      expect(out).toMatchObject({
        route: "free",
        fallback: { reason: "key-rejected", action: "update-key" },
      });
    },
  );

  it("statusOf reads status from common error shapes", () => {
    expect(statusOf({ status: 429 })).toBe(429);
    expect(statusOf({ response: { status: 402 } })).toBe(402);
    expect(statusOf(new Error("x"))).toBeNull();
  });
});
