/**
 * The eval task file: JSONL, one task per line, LOOSE.
 *
 * Only `id` is required. Every other field passes through untouched to the
 * adapter: the apps' existing task sets run as written. The runner itself
 * reads only the optional fields below (`taskModels`, `taskFolder`, …).
 */
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";

import type { ChatMessage } from "../complete.js";

/** A task: an `id` plus whatever the app's task set carries. */
export interface EvalTask {
  id: string;
  [field: string]: unknown;
}

export class EvalUsageError extends Error {
  override name = "EvalUsageError";
}

export const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** The arms, by their full names. */
export type EvalModel = "free" | "claude-sonnet" | "claude-opus";

const ALIASES: Record<string, EvalModel> = {
  free: "free",
  "claude-sonnet": "claude-sonnet",
  sonnet: "claude-sonnet",
  "claude-opus": "claude-opus",
  opus: "claude-opus",
};

/** `free`, `claude-sonnet`/`sonnet`, `claude-opus`/`opus` to the full name, else null. */
export function evalModelOf(name: string): EvalModel | null {
  return ALIASES[name.trim().toLowerCase()] ?? null;
}

/** Parse JSONL task text. Throws `EvalUsageError` naming the line on bad JSON or a missing, invalid or duplicate id. */
export function parseTasks(text: string, source = "tasks"): EvalTask[] {
  const tasks: EvalTask[] = [];
  const seen = new Set<string>();
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line) return;
    const where = `${source}:${i + 1}`;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new EvalUsageError(`${where}: not valid JSON`);
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new EvalUsageError(`${where}: each line must be a JSON object`);
    }
    const task = value as EvalTask;
    if (typeof task.id !== "string" || !task.id) throw new EvalUsageError(`${where}: missing "id"`);
    if (!TASK_ID.test(task.id)) {
      throw new EvalUsageError(
        `${where}: id ${JSON.stringify(task.id)} must match [A-Za-z0-9._-]+ and start with a letter or digit (it names a folder)`,
      );
    }
    if (seen.has(task.id)) throw new EvalUsageError(`${where}: duplicate id ${task.id}`);
    seen.add(task.id);
    tasks.push(task);
  });
  if (tasks.length === 0) throw new EvalUsageError(`${source}: no tasks`);
  return tasks;
}

export function loadTasks(path: string): EvalTask[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new EvalUsageError(`cannot read task file ${path}`);
  }
  return parseTasks(text, path);
}

const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const posInt = (v: unknown) =>
  typeof v === "number" && Number.isInteger(v) && v > 0 ? v : undefined;
const posNum = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;

/** The task's folder name: `folder`, else the basename of `task_dir`, else `id`. */
export function taskFolder(task: EvalTask): string {
  const raw =
    typeof task.folder === "string"
      ? task.folder
      : typeof task.task_dir === "string"
        ? task.task_dir
        : task.id;
  const name = basename(raw.replace(/\/+$/, ""));
  if (!TASK_ID.test(name))
    throw new EvalUsageError(
      `task ${task.id}: folder ${JSON.stringify(raw)} is not a plain folder name`,
    );
  return name;
}

/** The arms the task allows (`models` or `model_tiers`), or null when it says nothing. */
export function taskModels(task: EvalTask): EvalModel[] | null {
  const list = Array.isArray(task.models)
    ? task.models
    : Array.isArray(task.model_tiers)
      ? task.model_tiers
      : null;
  if (!list) return null;
  return list
    .map((m) => (typeof m === "string" ? evalModelOf(m) : null))
    .filter((m): m is EvalModel => m !== null);
}

/** Whether an arm may run on this task: `models` lists it, and Opus needs `opus: true` or "opus" in `models`. */
export function taskAllows(task: EvalTask, model: EvalModel): boolean {
  const models = taskModels(task);
  if (models && !models.includes(model)) return false;
  if (model === "claude-opus")
    return task.opus === true || (models?.includes("claude-opus") ?? false);
  return true;
}

/** `maxTokens`, `max_tokens` or `limits.max_output_tokens`. */
export function taskMaxTokens(task: EvalTask): number | undefined {
  return (
    posInt(task.maxTokens) ?? posInt(task.max_tokens) ?? posInt(obj(task.limits).max_output_tokens)
  );
}

export function taskTimeoutMs(task: EvalTask): number | undefined {
  return posInt(task.timeoutMs);
}

/** Per task, per arm cost cap: `limits.max_cost_usd`. */
export function taskCostCap(task: EvalTask): number | undefined {
  return posNum(obj(task.limits).max_cost_usd);
}

export function taskTemperature(task: EvalTask): number | undefined {
  return typeof task.temperature === "number" ? task.temperature : undefined;
}

function readMessagesFile(task: EvalTask, file: string, dirs: string[]): ChatMessage[] {
  for (const dir of dirs) {
    let text: string;
    try {
      text = readFileSync(join(dir, file), "utf8");
    } catch {
      continue;
    }
    const value: unknown = JSON.parse(text);
    if (!Array.isArray(value))
      throw new EvalUsageError(`task ${task.id}: ${file} is not a JSON array of messages`);
    return value as ChatMessage[];
  }
  throw new EvalUsageError(`task ${task.id}: messages_file ${file} not found`);
}

/**
 * The one call a task sends in direct mode (no adapter): `messages`, else
 * `messages_file` (JSON array, relative to the task folder, else to the task
 * file's folder), else `prompt` (+ `system`), else `input.question` /
 * `input.message`.
 */
export function directMessages(task: EvalTask, taskDir: string, tasksDir: string): ChatMessage[] {
  if (Array.isArray(task.messages) && task.messages.length) return task.messages as ChatMessage[];
  if (typeof task.messages_file === "string")
    return readMessagesFile(task, task.messages_file, [taskDir, tasksDir]);
  const system =
    typeof task.system === "string" && task.system
      ? [{ role: "system" as const, content: task.system }]
      : [];
  if (typeof task.prompt === "string") return [...system, { role: "user", content: task.prompt }];
  const input = obj(task.input);
  const q =
    typeof input.question === "string"
      ? input.question
      : typeof input.message === "string"
        ? input.message
        : null;
  if (q !== null) return [...system, { role: "user", content: q }];
  throw new EvalUsageError(
    `task ${task.id}: with no --target it needs messages, messages_file, prompt or input.question`,
  );
}
