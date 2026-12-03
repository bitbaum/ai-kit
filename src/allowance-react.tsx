/**
 * The allowance, as people see it: a percentage bar, a notice at 80% and at
 * 100%, the reset date, and — when a call fell back to the free model — one
 * line and one button. Never a token count, never "unlimited".
 *
 * Words are props (`labels`) so an app can translate them; the defaults are
 * English. Colours come from CSS variables with neutral fallbacks (Bitcoin
 * orange is not used here).
 */
import type { AllowanceStatus, Fallback } from "./allowance.js";

export interface AllowanceLabels {
  used: (percent: number, resetDate: string) => string;
  notice80: (resetDate: string) => string;
  over: (resetDate: string) => string;
  getPlan: string;
  updateKey: string;
  banner: Record<Fallback["reason"], string>;
}

export const DEFAULT_ALLOWANCE_LABELS: AllowanceLabels = {
  used: (p, d) => `${p}% of this month's allowance used · resets ${d}`,
  notice80: (d) => `You have used most of this month's allowance. It resets ${d}.`,
  over: (d) =>
    `This month's allowance is used up. Answers come from the free model until ${d}. You are never charged extra.`,
  getPlan: "Get a plan",
  updateKey: "Update key",
  banner: {
    "over-allowance": "Your allowance is used up, so this answer came from the free model.",
    "no-plan": "This answer came from the free model.",
    "provider-limit": "The model is busy, so this answer came from the free model.",
    "key-rejected": "Your key was not accepted, so this answer came from the free model.",
  },
};

function formatDate(iso: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, { day: "numeric", month: "long", timeZone: "UTC" }).format(
    new Date(iso),
  );
}

export interface UsageMeterProps {
  status: AllowanceStatus;
  locale?: string;
  labels?: Partial<AllowanceLabels>;
  /** Called by the one button shown at 100%. */
  onGetPlan?: () => void;
}

export function UsageMeter({ status, locale = "en", labels, onGetPlan }: UsageMeterProps) {
  if (!status.paid) return null;
  const L = { ...DEFAULT_ALLOWANCE_LABELS, ...labels };
  const date = formatDate(status.resetsAt, locale);
  const shown = Math.min(100, status.percent);
  const tone =
    status.level === "over"
      ? "var(--meter-over, #b42318)"
      : status.level === "notice80"
        ? "var(--meter-warn, #b54708)"
        : "var(--meter-ok, #475467)";
  return (
    <div data-allowance-meter data-level={status.level} style={{ display: "grid", gap: 6 }}>
      <div
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={shown}
        aria-label={L.used(shown, date)}
        style={{ height: 8, borderRadius: 4, background: "var(--meter-track, #eaecf0)" }}
      >
        <div style={{ width: `${shown}%`, height: "100%", borderRadius: 4, background: tone }} />
      </div>
      <p style={{ margin: 0, fontSize: 13 }}>{L.used(shown, date)}</p>
      {status.level === "notice80" ? (
        <p role="status" style={{ margin: 0, fontSize: 13, color: tone }}>
          {L.notice80(date)}
        </p>
      ) : null}
      {status.level === "over" ? (
        <div
          role="status"
          style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}
        >
          <span style={{ fontSize: 13, color: tone }}>{L.over(date)}</span>
          {onGetPlan ? (
            <button type="button" onClick={onGetPlan}>
              {L.getPlan}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export interface FallbackBannerProps {
  fallback: Fallback;
  labels?: Partial<AllowanceLabels>;
  /** The ONE button: `update-key` or `get-plan`, whichever `fallback.action` says. */
  onAction: (action: Fallback["action"]) => void;
}

export function FallbackBanner({ fallback, labels, onAction }: FallbackBannerProps) {
  const L = { ...DEFAULT_ALLOWANCE_LABELS, ...labels };
  return (
    <div
      role="status"
      data-fallback-banner={fallback.reason}
      style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", fontSize: 13 }}
    >
      <span>{L.banner[fallback.reason]}</span>
      <button type="button" onClick={() => onAction(fallback.action)}>
        {fallback.action === "update-key" ? L.updateKey : L.getPlan}
      </button>
    </div>
  );
}
