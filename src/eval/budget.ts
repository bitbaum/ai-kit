/**
 * The eval runner's hard spend cap, per app key, kept in `<out>/spend.json`.
 *
 * spend.json is the only budget truth. Before every Anthropic request (each
 * retry too) the runner takes `<out>/spend.json.lock`, re-reads the file and
 * reserves a PESSIMISTIC cost (input estimated high from characters, plus the
 * request's whole max_tokens at the output price). A reservation that would
 * take spent + open reservations past the cap is refused: no request is sent.
 * After the reply the reservation is replaced by the cost from usage; an HTTP
 * error releases it; an unknown outcome (timeout, dropped connection) keeps the
 * pessimistic figure as spent and flags it uncertain. Two runners sharing one
 * `--out` therefore cannot overspend.
 *
 * This is separate from ./spend (AI_PAID_DISABLED, the fleet's daily caps):
 * those guard live app traffic; this runner is offline and does not use them.
 */
import { randomUUID } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { priceOf } from "../prices.js";

/** The hard cap per app key, USD. `--cap-usd` may only lower it. */
export const EVAL_CAP_USD = 22;
/** A lock older than this whose holder is gone is taken over. */
export const LOCK_STALE_MS = 60_000;

export class BudgetExceededError extends Error {
  override name = "BudgetExceededError";
  constructor(
    message: string,
    readonly neededUsd: number,
    readonly leftUsd: number,
  ) {
    super(message);
  }
}

export interface SpendEntry {
  at: string;
  task_id?: string;
  model: string;
  status: "settled" | "released" | "uncertain";
  cost_usd: number;
  input_tokens?: number;
  output_tokens?: number;
}

export interface Reservation {
  id: string;
  usd: number;
  pid: number;
  at: string;
}

export interface SpendRun {
  run_id: string;
  started_at: string;
  pair: string;
  tasks: number;
  cost_usd: number;
  status: "running" | "done" | "failed" | "refused";
  ended_at?: string;
}

/**
 * spend.json, in the shape the apps' eval folders already hold
 * (`{ app, cap_usd, spent_usd, currency, runs, note }`), with the runner's
 * fields added. Unknown keys and `note` are kept as they are.
 */
export interface SpendFile {
  app: string;
  cap_usd: number;
  /** Settled costs plus uncertain (kept pessimistic) ones. */
  spent_usd: number;
  currency?: string;
  runs: SpendRun[];
  note?: string;
  /** The part of `spent_usd` whose outcome is unknown. */
  uncertain_usd: number;
  /** Open reservations (calls in flight). */
  reserved_usd: number;
  calls: number;
  updated_at: string;
  reservations: Reservation[];
  entries: SpendEntry[];
  refusals: Array<{
    at: string;
    needed_usd: number;
    left_usd: number;
    model: string;
    scope: "app" | "task";
  }>;
  [key: string]: unknown;
}

const round = (n: number) => Math.round(n * 1e8) / 1e8;

/** Input tokens estimated HIGH from characters (2.5 characters a token). */
export function estimateInputTokens(chars: number): number {
  return Math.ceil(Math.max(0, chars) / 2.5);
}

/** Worst case for one request: input estimated high plus all of `maxTokens` at the output price. */
export function pessimisticCost(model: string, chars: number, maxTokens: number): number {
  const p = priceOf("anthropic", model);
  if (!p) throw new Error(`no price for ${model}: refusing to call a model whose cost is unknown`);
  return (estimateInputTokens(chars) * p.input + Math.max(0, maxTokens) * p.output) / 1_000_000;
}

function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Run `fn` holding `<path>.lock` (created with O_EXCL). A lock older than 60 s
 * whose pid is dead is removed; otherwise waits up to `waitMs`, then throws.
 */
export async function withFileLock<T>(path: string, fn: () => T, waitMs = 15_000): Promise<T> {
  const lock = `${path}.lock`;
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const fd = openSync(lock, "wx", 0o600);
      writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      closeSync(fd);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try {
        const held = JSON.parse(readFileSync(lock, "utf8")) as { pid?: number };
        const age = Date.now() - statSync(lock).mtimeMs;
        if (age > LOCK_STALE_MS && !alive(Number(held.pid))) unlinkSync(lock);
      } catch {
        // Half-written or just removed: try again.
      }
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${lock}`, { cause: e });
      await sleep(10 + Math.floor(Math.random() * 20));
    }
  }
  try {
    return fn();
  } finally {
    try {
      unlinkSync(lock);
    } catch {
      // Already gone.
    }
  }
}

/** Write JSON atomically: a temp file in the same directory, then rename. */
export function writeJsonAtomic(path: string, value: unknown): void {
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

export function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`cannot parse ${path}: refusing to guess what was spent`, { cause: e });
  }
}

export class EvalBudget {
  readonly path: string;
  readonly capUsd: number;

  constructor(
    readonly outDir: string,
    readonly app: string,
    capUsd: number = EVAL_CAP_USD,
  ) {
    if (!(capUsd > 0) || capUsd > EVAL_CAP_USD) {
      throw new Error(`cap must be above 0 and at most ${EVAL_CAP_USD} USD`);
    }
    mkdirSync(outDir, { recursive: true });
    this.path = join(outDir, "spend.json");
    const existing = readJson<{ cap_usd?: unknown }>(this.path);
    const fileCap = typeof existing?.cap_usd === "number" ? existing.cap_usd : EVAL_CAP_USD;
    if (fileCap > EVAL_CAP_USD) {
      throw new Error(
        `${this.path} says cap_usd ${fileCap}: the cap is at most ${EVAL_CAP_USD} USD; refusing to run`,
      );
    }
    this.capUsd = Math.min(capUsd, fileCap);
  }

  /** The current file (or a new one). A reservation whose process is gone counts as uncertain spend. */
  read(): SpendFile {
    const f = (readJson<SpendFile>(this.path) ?? {
      app: this.app,
      cap_usd: EVAL_CAP_USD,
      spent_usd: 0,
      currency: "USD",
      runs: [],
    }) as SpendFile;
    f.spent_usd = typeof f.spent_usd === "number" ? f.spent_usd : 0;
    f.uncertain_usd = typeof f.uncertain_usd === "number" ? f.uncertain_usd : 0;
    f.calls = typeof f.calls === "number" ? f.calls : 0;
    f.runs = Array.isArray(f.runs) ? f.runs : [];
    f.reservations = Array.isArray(f.reservations) ? f.reservations : [];
    f.entries = Array.isArray(f.entries) ? f.entries : [];
    f.refusals = Array.isArray(f.refusals) ? f.refusals : [];
    for (const r of [...f.reservations]) {
      if (r.pid !== process.pid && !alive(r.pid)) {
        f.reservations = f.reservations.filter((x) => x !== r);
        f.spent_usd = round(f.spent_usd + r.usd);
        f.uncertain_usd = round(f.uncertain_usd + r.usd);
        f.entries.push({ at: r.at, model: "unknown", status: "uncertain", cost_usd: r.usd });
      }
    }
    f.reserved_usd = round(f.reservations.reduce((s, r) => s + r.usd, 0));
    return f;
  }

  private save(f: SpendFile): void {
    f.reserved_usd = round(f.reservations.reduce((s, r) => s + r.usd, 0));
    f.updated_at = new Date().toISOString();
    writeJsonAtomic(this.path, f);
  }

  /** Spent so far (settled + uncertain). */
  spent(): number {
    return this.read().spent_usd;
  }

  /** Record a run in `runs` (and create spend.json in the apps' shape when absent). */
  async startRun(run: Omit<SpendRun, "cost_usd" | "status">): Promise<void> {
    await withFileLock(this.path, () => {
      const f = this.read();
      f.runs.push({ ...run, cost_usd: 0, status: "running" });
      this.save(f);
    });
  }

  async endRun(runId: string, costUsd: number, status: SpendRun["status"]): Promise<void> {
    await withFileLock(this.path, () => {
      const f = this.read();
      const run = f.runs.find((r) => r.run_id === runId);
      if (run)
        Object.assign(run, {
          cost_usd: round(costUsd),
          status,
          ended_at: new Date().toISOString(),
        });
      this.save(f);
    });
  }

  /** Reserve `usd` or throw `BudgetExceededError` (and record the refusal). */
  async reserve(usd: number, model: string): Promise<string> {
    return withFileLock(this.path, () => {
      const f = this.read();
      const left = round(this.capUsd - f.spent_usd - f.reserved_usd);
      if (usd > left) {
        f.refusals.push({
          at: new Date().toISOString(),
          needed_usd: round(usd),
          left_usd: left,
          model,
          scope: "app",
        });
        this.save(f);
        throw new BudgetExceededError(
          `budget refused: this call could cost up to $${usd.toFixed(4)}, $${Math.max(0, left).toFixed(4)} of the $${this.capUsd} cap is left for ${this.app}`,
          usd,
          left,
        );
      }
      const id = randomUUID();
      f.reservations.push({ id, usd: round(usd), pid: process.pid, at: new Date().toISOString() });
      this.save(f);
      return id;
    });
  }

  /** Note a refusal by a task's own cap (limits.max_cost_usd); nothing is reserved. */
  async refuseTask(usd: number, left: number, model: string): Promise<void> {
    await withFileLock(this.path, () => {
      const f = this.read();
      f.refusals.push({
        at: new Date().toISOString(),
        needed_usd: round(usd),
        left_usd: round(left),
        model,
        scope: "task",
      });
      this.save(f);
    });
  }

  private async finish(
    id: string,
    entry: Omit<SpendEntry, "at">,
    uncertain: boolean,
  ): Promise<SpendFile> {
    return withFileLock(this.path, () => {
      const f = this.read();
      const r = f.reservations.find((x) => x.id === id);
      f.reservations = f.reservations.filter((x) => x.id !== id);
      const cost = uncertain ? (r?.usd ?? entry.cost_usd) : entry.cost_usd;
      if (entry.status !== "released") {
        f.spent_usd = round(f.spent_usd + cost);
        f.calls += 1;
      }
      if (uncertain) f.uncertain_usd = round(f.uncertain_usd + cost);
      f.entries.push({ at: new Date().toISOString(), ...entry, cost_usd: round(cost) });
      this.save(f);
      return f;
    });
  }

  /** Replace the reservation with the real cost. */
  settle(id: string, entry: Omit<SpendEntry, "at" | "status">): Promise<SpendFile> {
    return this.finish(id, { ...entry, status: "settled" }, false);
  }

  /** The request got an HTTP error: nothing was billed, the reservation goes. */
  release(id: string, entry: { task_id?: string; model: string }): Promise<SpendFile> {
    return this.finish(id, { ...entry, status: "released", cost_usd: 0 }, false);
  }

  /** The outcome is unknown: keep the pessimistic figure as spent, flagged uncertain. */
  uncertain(id: string, entry: { task_id?: string; model: string }): Promise<SpendFile> {
    return this.finish(id, { ...entry, status: "uncertain", cost_usd: 0 }, true);
  }
}
