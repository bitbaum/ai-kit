/**
 * A fixed clock per task: `Date.now()`, `new Date()` and `Date()` start at
 * the task's `now` and advance with real elapsed time; `Date` with arguments,
 * Intl and time zones are untouched. Restored in `finally`.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import type { EvalTask } from "./tasks.js";

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

function fromValue(v: unknown, dirs: string[]): string | undefined {
  if (typeof v !== "string" || !v) return undefined;
  if (ISO.test(v) && !Number.isNaN(Date.parse(v))) return v;
  for (const dir of dirs) {
    try {
      const j = JSON.parse(readFileSync(join(dir, v), "utf8")) as { now?: unknown };
      if (typeof j.now === "string" && !Number.isNaN(Date.parse(j.now))) return j.now;
    } catch {
      // Try the next folder.
    }
  }
  return undefined;
}

/** `task.now` | `task.clock` | `task.runner.clock` (ISO, or a JSON file with `now`) | `task.input.now` | `task.inputs.now`. */
export function taskNow(task: EvalTask, taskDir: string, tasksDir: string): string | undefined {
  const dirs = [taskDir, tasksDir];
  const runner =
    task.runner && typeof task.runner === "object" ? (task.runner as { clock?: unknown }) : {};
  const input =
    task.input && typeof task.input === "object" ? (task.input as { now?: unknown }) : {};
  const inputs =
    task.inputs && typeof task.inputs === "object" ? (task.inputs as { now?: unknown }) : {};
  return (
    fromValue(task.now, dirs) ??
    fromValue(task.clock, dirs) ??
    fromValue(runner.clock, dirs) ??
    fromValue(input.now, dirs) ??
    fromValue(inputs.now, dirs)
  );
}

let depth = 0;

/** Run `fn` with the global clock starting at `now`. Nested calls keep the outer clock. */
export async function withClock<T>(now: string | undefined, fn: () => Promise<T> | T): Promise<T> {
  if (!now || depth > 0) return fn();
  const start = Date.parse(now);
  if (Number.isNaN(start)) throw new Error(`not a date: ${now}`);
  const RealDate = Date;
  const t0 = performance.now();
  const current = () => start + Math.floor(performance.now() - t0);
  function FakeDate(this: unknown, ...args: unknown[]): unknown {
    if (!new.target) return new RealDate(current()).toString();
    if (args.length === 0) return new RealDate(current());
    return new (RealDate as unknown as new (...a: unknown[]) => Date)(...args);
  }
  Object.setPrototypeOf(FakeDate, RealDate);
  FakeDate.prototype = RealDate.prototype;
  (FakeDate as unknown as { now: () => number }).now = current;
  globalThis.Date = FakeDate as unknown as DateConstructor;
  depth++;
  try {
    return await fn();
  } finally {
    depth--;
    globalThis.Date = RealDate;
  }
}
