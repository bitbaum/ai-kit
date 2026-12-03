import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { FallbackBanner, UsageMeter } from "../../src/allowance-react.js";
import type { AllowanceStatus } from "../../src/allowance.js";

const base: AllowanceStatus = {
  planId: "pro",
  paid: true,
  percent: 10,
  level: "ok",
  resetsAt: "2027-01-01T00:00:00.000Z",
};
const html = (s: Partial<AllowanceStatus>) =>
  renderToStaticMarkup(<UsageMeter status={{ ...base, ...s }} onGetPlan={() => {}} />);

describe("UsageMeter", () => {
  it("shows a percentage bar and the reset date, no button", () => {
    const out = html({});
    expect(out).toContain('aria-valuenow="10"');
    expect(out).toContain("10% of this month&#x27;s allowance used · resets January 1");
    expect(out).not.toContain("<button");
  });
  it("notes 80% without a button", () => {
    const out = html({ percent: 85, level: "notice80" });
    expect(out).toContain("used most of this month");
    expect(out).not.toContain("<button");
  });
  it("at 100% says the free model answers and offers one button; bar capped at 100", () => {
    const out = html({ percent: 140, level: "over" });
    expect(out).toContain('aria-valuenow="100"');
    expect(out).toContain("free model until January 1");
    expect(out.match(/<button/g)).toHaveLength(1);
    expect(out).toContain("Get a plan");
  });
  it("renders nothing on a plan without an allowance", () => {
    expect(html({ paid: false })).toBe("");
  });
  it("never says unlimited or tokens", () => {
    for (const s of [
      {},
      { percent: 90, level: "notice80" as const },
      { percent: 100, level: "over" as const },
    ]) {
      expect(html(s).toLowerCase()).not.toMatch(/unlimited|token/);
    }
  });
});

describe("FallbackBanner", () => {
  it("is one line and one button, 'Update key' for a key problem", () => {
    const out = renderToStaticMarkup(
      <FallbackBanner
        fallback={{ reason: "key-rejected", action: "update-key" }}
        onAction={vi.fn()}
      />,
    );
    expect(out.match(/<button/g)).toHaveLength(1);
    expect(out).toContain("Update key");
    expect(out).not.toContain("Get a plan");
  });
  it("is 'Get a plan' otherwise", () => {
    const out = renderToStaticMarkup(
      <FallbackBanner
        fallback={{ reason: "over-allowance", action: "get-plan" }}
        onAction={vi.fn()}
      />,
    );
    expect(out).toContain("Get a plan");
  });
});
