/**
 * The eval runner: every task through each arm of each pair, written for blind
 * scoring into the apps' existing task folders. See README "Offline eval runner".
 */
import { randomInt } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";

import type { Env, Link } from "../chain.js";
import type { ChatMessage, ToolCall } from "../complete.js";
import {
  anthropicCall,
  AnthropicCallError,
  DEFAULT_EVAL_MAX_TOKENS,
  DEFAULT_MIN_CLAUDE_TOKENS,
  TaskCapError,
  type EvalEffort,
} from "./anthropic.js";
import { taskNow, withClock } from "./clock.js";
import {
  BudgetExceededError,
  EVAL_CAP_USD,
  EvalBudget,
  pessimisticCost,
  readJson,
  withFileLock,
  writeJsonAtomic,
} from "./budget.js";
import { evalFreeLinks, freeArmEnv, freeCall } from "./free.js";
import { errorText } from "./redact.js";
import { openAIError, openAIResponse, withFetchShim, type ShimRequest } from "./shim.js";
import {
  directMessages,
  EvalUsageError,
  TASK_ID,
  taskAllows,
  taskCostCap,
  taskFolder,
  taskMaxTokens,
  taskTemperature,
  taskTimeoutMs,
  type EvalModel,
  type EvalTask,
} from "./tasks.js";
import { createReplay, toolScriptOf, type ReplayedCall } from "./tools.js";

export type { EvalModel };

/** The arms a run can compare, and the model id behind each Claude arm. */
export const EVAL_MODELS: Record<EvalModel, string | null> = {
  free: null,
  "claude-sonnet": process.env.AI_EVAL_SONNET_MODEL?.trim() || null,
  "claude-opus": process.env.AI_EVAL_OPUS_MODEL?.trim() || null,
};

export const isEvalModel = (s: string): s is EvalModel => Object.hasOwn(EVAL_MODELS, s);

/** What `ctx.complete` takes. */
export interface EvalCompleteOptions {
  messages: ChatMessage[];
  /** Prepended as a system message. */
  system?: string;
  maxTokens?: number;
  /** OpenAI function tools. */
  tools?: unknown[];
  /** OpenAI `response_format`. */
  responseFormat?: unknown;
  /** Sent on the free arm only: the Claude models reject sampling parameters. */
  temperature?: number;
  /** Names the call in the record (e.g. "media_plan"). */
  label?: string;
}

export interface EvalCompleteResult {
  text: string;
  toolCalls: ToolCall[];
  usage: { inputTokens: number | null; outputTokens: number | null };
  /** The arm (`free`, `claude-sonnet`, `claude-opus`). */
  model: EvalModel;
}

export interface EvalToolLoopOptions {
  system?: string;
  messages: ChatMessage[];
  tools: unknown[];
  /** Default `task.limits.max_rounds`, else 6. */
  maxRounds?: number;
  maxTokens?: number;
  label?: string;
}

export interface EvalContext {
  app: string;
  taskId: string;
  /** The arm. */
  model: EvalModel;
  /** The task as written in tasks.jsonl, untouched. */
  task: EvalTask;
  /** The task's existing folder (input.json, article.txt, messages.json, …). */
  taskDir: string;
  /** The folder of tasks.jsonl. */
  tasksDir: string;
  /** The task's fixed clock (ISO with offset), when it has one. */
  now: string | undefined;
  /** Whether the app's own post-checks/retries should run (`--backstops`). */
  backstops: boolean;
  signal: AbortSignal;
  /** One model call, metered and recorded. */
  complete(options: EvalCompleteOptions): Promise<EvalCompleteResult>;
  /** Run the app's own function; its chat-completions requests are routed to this arm (and the clock applied). */
  shim<T>(fn: () => Promise<T> | T): Promise<T>;
  /** Run `fn` with `Date` starting at `now`. */
  withClock<T>(fn: () => Promise<T> | T): Promise<T>;
  /** A fixture file, relative to the task folder, else the task file's folder: JSON parsed, else text. */
  fixtures(relPath: string): unknown;
  /** Answer a tool call from the task's scripted fixtures; recorded in order. */
  replayTool(name: string, args: unknown): unknown;
  /** complete() → replay every tool call → feed results back, until no tool call or maxRounds. */
  toolLoop(
    options: EvalToolLoopOptions,
  ): Promise<{ text: string; messages: ChatMessage[]; rounds: number }>;
}

export type EvalTargetResult =
  | string
  | {
      output?: string | object;
      answer?: string;
      tool_calls?: unknown[];
      case?: unknown;
      stages?: Record<string, string | object>;
      parts?: Record<string, string | object>;
      notes?: unknown;
    };
export type EvalTarget = (task: EvalTask, ctx: EvalContext) => Promise<EvalTargetResult>;

/** Identity, for types: `export const run = defineEvalTarget(async (task, ctx) => …)`. */
export function defineEvalTarget(target: EvalTarget): EvalTarget {
  return target;
}

export interface RunEvalOptions {
  app: string;
  tasks: EvalTask[];
  /** Pairs to compare; a one-element pair (`["claude-opus"]`) is a one-arm run. */
  pairs: Array<[EvalModel] | [EvalModel, EvalModel]>;
  out: string;
  /** The folder of tasks.jsonl, holding the task folders. Default `out`. */
  tasksDir?: string;
  target?: EvalTarget;
  /** Default max_tokens when neither the call nor the task gives one. */
  maxTokens?: number;
  /** The least max_tokens a Claude arm sends (default 2048). */
  minClaudeTokens?: number;
  /** `output_config.effort` for Claude arms; short tasks (cap below the floor) default to low. */
  effort?: EvalEffort;
  only?: string[];
  /** Environment for the free arm's provider keys. Never written anywhere. */
  env?: Env;
  freePrefix?: string;
  /** Free links instead of the kit's chain (tests). Grok and paid links are still removed. */
  freeLinks?: Link[];
  anthropicKey?: string;
  capUsd?: number;
  /** Default true; false writes under `<out>/nobackstops/`. */
  backstops?: boolean;
  dryRun?: boolean;
  force?: boolean;
  /** For the Anthropic API and the kit's free chain. Defaults to the global fetch at start. */
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  log?: (line: string) => void;
  coin?: () => 0 | 1;
}

export interface RunEvalResult {
  exitCode: 0 | 3 | 4;
  failed: string[];
  /** Arms skipped because they already had output. */
  skipped: number;
  /** Task × pair combinations skipped because the task does not take that pair (`models`, `opus`). */
  notForTask: string[];
  ran: number;
  spentUsd: number;
  refused?: string;
  worstCaseUsd?: number;
}

/** One record per task × arm: Causius' grader contract first, extras after. */
export interface EvalRecord {
  task_id: string;
  model: EvalModel;
  output: {
    answer: string;
    tool_calls: unknown[];
    case?: unknown;
    stages?: Record<string, unknown>;
    value?: unknown;
    parts?: Record<string, unknown>;
  };
  tokens_in: number | null;
  tokens_out: number | null;
  tokens: { input: number | null; output: number | null };
  cost_usd: number;
  latency_ms: number;
  errors: Array<{ message: string; kind: string; status?: number }>;
  retries: number;
  backstops: boolean;
  now: string | null;
  calls: CallRecord[];
  model_id: string | null;
  link: string[];
  [extra: string]: unknown;
}

interface CallRecord {
  label: string | null;
  messages: ChatMessage[];
  text: string;
  toolCalls: ToolCall[];
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number;
  latencyMs: number;
  retries: number;
  error: string | null;
  max_tokens_requested: number | null;
  max_tokens_sent: number | null;
}

const SHORT: Record<EvalModel, string> = {
  free: "free",
  "claude-sonnet": "sonnet",
  "claude-opus": "opus",
};

export function pairName(pair: readonly EvalModel[]): string {
  return pair.length === 1
    ? `only-${SHORT[pair[0] as EvalModel]}`
    : pair.map((m) => SHORT[m]).join("-vs-");
}

type Slot = "A" | "B";
type KeyFile = Record<string, Partial<Record<Slot, EvalModel>>>;

function stamp(d = new Date()): string {
  return d
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
}

const round = (n: number) => Math.round(n * 1e8) / 1e8;
const asText = (v: unknown) => (typeof v === "string" ? v : `${JSON.stringify(v, null, 2)}\n`);
const ext = (v: unknown) => (typeof v === "string" ? "md" : "json");

/** Normalise what an adapter returned into the record's `output`. */
export function normaliseOutput(
  r: EvalTargetResult,
  replayed: ReplayedCall[],
): EvalRecord["output"] {
  if (typeof r === "string") return { answer: r, tool_calls: replayed };
  if (!r || typeof r !== "object") throw new Error("the target must return a string or an object");
  const out: EvalRecord["output"] = {
    answer: "",
    tool_calls: Array.isArray(r.tool_calls) ? r.tool_calls : replayed,
  };
  if (typeof r.answer === "string") out.answer = r.answer;
  else if (typeof r.output === "string") out.answer = r.output;
  else if (r.output && typeof r.output === "object") {
    out.answer = JSON.stringify(r.output);
    out.value = r.output;
  } else if (r.case === undefined && r.stages === undefined) {
    throw new Error("the target must return a string, { answer }, { output } or { case }");
  }
  if (r.case !== undefined) out.case = r.case;
  if (r.stages) out.stages = r.stages;
  if (r.parts) out.parts = r.parts;
  return out;
}

function readFixture(rel: string, dirs: string[]): unknown {
  for (const dir of dirs) {
    let text: string;
    try {
      text = readFileSync(join(dir, rel), "utf8");
    } catch {
      continue;
    }
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  throw new Error(`fixture ${rel} not found`);
}

/** Run the eval. Throws `EvalUsageError` on bad options; a budget refusal returns exit code 3. */
export async function runEval(options: RunEvalOptions): Promise<RunEvalResult> {
  const log = options.log ?? (() => {});
  const { app, out } = options;
  const tasksDir = options.tasksDir ?? out;
  const backstops = options.backstops ?? true;
  if (!TASK_ID.test(app))
    throw new EvalUsageError(`app ${JSON.stringify(app)} must match [A-Za-z0-9._-]+`);
  if (options.pairs.length === 0) throw new EvalUsageError("give at least one --pair or --model");
  for (const p of options.pairs) {
    for (const m of p)
      if (!isEvalModel(m)) throw new EvalUsageError(`unknown model ${m} (free, sonnet, opus)`);
    if (p.length === 2 && p[0] === p[1])
      throw new EvalUsageError(`a pair needs two different models: ${p.join(":")}`);
  }
  const names = options.pairs.map(pairName);
  if (new Set(names).size !== names.length)
    throw new EvalUsageError("the same pair is given twice");
  const only = options.only?.length ? new Set(options.only) : null;
  if (only) {
    const missing = [...only].filter((id) => !options.tasks.some((t) => t.id === id));
    if (missing.length)
      throw new EvalUsageError(`--only names unknown task ids: ${missing.join(", ")}`);
  }
  const tasks = only ? options.tasks.filter((t) => only.has(t.id)) : options.tasks;
  const folders = new Map<string, string>();
  for (const t of tasks) {
    const f = taskFolder(t);
    if (names.includes(f) || f === "nobackstops" || f.startsWith("_")) {
      throw new EvalUsageError(`task ${t.id}: folder ${f} collides with a folder the runner uses`);
    }
    if ([...folders.values()].includes(f))
      throw new EvalUsageError(`task ${t.id}: folder ${f} is used by two tasks`);
    folders.set(t.id, f);
    if (!options.target) directMessages(t, join(tasksDir, f), tasksDir);
  }
  const defaultMax = options.maxTokens ?? DEFAULT_EVAL_MAX_TOKENS;
  const minClaude = options.minClaudeTokens ?? DEFAULT_MIN_CLAUDE_TOKENS;
  const needsKey = options.pairs.some((p) => p.some((m) => m !== "free"));
  for (const arm of new Set(options.pairs.flat())) {
    if (arm !== "free" && !EVAL_MODELS[arm]) {
      const variable = arm.includes("sonnet") ? "AI_EVAL_SONNET_MODEL" : "AI_EVAL_OPUS_MODEL";
      throw new EvalUsageError(
        `Set ${variable} to a model available to your provider key before running or estimating this arm.`,
      );
    }
  }
  const budget = new EvalBudget(out, app, options.capUsd ?? EVAL_CAP_USD);

  if (options.dryRun) {
    let worst = 0;
    let runs = 0;
    for (const p of options.pairs) {
      for (const t of tasks) {
        if (!p.every((m) => taskAllows(t, m))) continue;
        runs++;
        for (const m of p) {
          const id = EVAL_MODELS[m];
          if (!id) continue;
          const chars = options.target
            ? JSON.stringify(t).length
            : JSON.stringify(
                directMessages(t, join(tasksDir, folders.get(t.id) as string), tasksDir),
              ).length;
          worst += pessimisticCost(id, chars, Math.max(taskMaxTokens(t) ?? defaultMax, minClaude));
        }
      }
    }
    const spent = budget.read();
    log(
      `dry run: ${app}, ${tasks.length} task(s), pairs ${names.join(", ")}, ${runs} task×pair run(s), backstops ${backstops ? "on" : "off"}, out ${out}`,
    );
    log(
      `worst case for one call per task per Claude arm: $${worst.toFixed(4)}${options.target ? " (a chain making N calls per task costs up to N times this)" : ""}`,
    );
    log(
      `spent so far $${spent.spent_usd.toFixed(4)} of the $${budget.capUsd} cap; nothing was called`,
    );
    return {
      exitCode: 0,
      failed: [],
      skipped: 0,
      notForTask: [],
      ran: 0,
      spentUsd: spent.spent_usd,
      worstCaseUsd: worst,
    };
  }

  if (needsKey && !options.anthropicKey)
    throw new EvalUsageError("a Claude arm needs the AI_EVAL_ANTHROPIC_KEY key");
  const netFetch = options.fetchImpl ?? globalThis.fetch;
  const freeEnv = freeArmEnv(options.env ?? {}, out);
  const freeLinks = evalFreeLinks(freeEnv, options.freePrefix, options.freeLinks);
  const keyPath = join(out, "KEY.json");
  const coin = options.coin ?? (() => randomInt(2) as 0 | 1);
  const privateDir = join(out, "_private");
  const runsDir = join(privateDir, "runs");
  mkdirSync(runsDir, { recursive: true });
  const resultsPath = join(privateDir, "results.jsonl");
  const manifestPath = join(privateDir, "created.json");
  const created = new Set<string>(readJson<string[]>(manifestPath) ?? []);
  const runStamp = stamp();
  const root = backstops ? "" : "nobackstops";

  // The app's own complete() calls under the shim log here, not to the fleet's usage log.
  const prevUsageDir = process.env.AI_USAGE_DIR;
  process.env.AI_USAGE_DIR = freeEnv.AI_USAGE_DIR;

  /** Write a file the runner owns; never one a dev put there. */
  const put = (rel: string, content: string) => {
    const abs = join(out, rel);
    if (existsSync(abs) && !created.has(rel)) {
      throw new Error(`refusing to overwrite ${rel}: the runner did not create it`);
    }
    mkdirSync(dirname(abs), { recursive: true });
    if (rel.endsWith(".json")) writeJsonAtomic(abs, JSON.parse(content));
    else writeFileSync(abs, content);
    created.add(rel);
  };
  const remove = (rel: string) => {
    if (!created.has(rel)) return;
    rmSync(join(out, rel), { force: true });
    created.delete(rel);
  };
  const saveManifest = () => writeJsonAtomic(manifestPath, [...created].sort());

  const result: RunEvalResult = {
    exitCode: 0,
    failed: [],
    skipped: 0,
    notForTask: [],
    ran: 0,
    spentUsd: 0,
  };

  const runArm = async (
    task: EvalTask,
    model: EvalModel,
    taskDir: string,
    now: string | undefined,
  ) => {
    const calls: CallRecord[] = [];
    const links: string[] = [];
    const errors: EvalRecord["errors"] = [];
    const replay = createReplay(toolScriptOf(task));
    const controller = new AbortController();
    const modelId = EVAL_MODELS[model];
    const cap = taskCostCap(task);
    let cost = 0;
    let retries = 0;
    let tokensIn: number | null = 0;
    let tokensOut: number | null = 0;
    let temperatureIgnored = false;
    let maxRequested: number | null = null;
    let maxSent: number | null = null;
    let effortSent: EvalEffort | null = null;
    let stop: BudgetExceededError | null = null;
    const add = (i: number | null, o: number | null) => {
      tokensIn = i === null || tokensIn === null ? null : tokensIn + i;
      tokensOut = o === null || tokensOut === null ? null : tokensOut + o;
    };

    /** One model call for this arm, recorded. `raw` carries the OpenAI body when it came through the shim. */
    const call = async (
      o: EvalCompleteOptions & { raw?: ShimRequest },
    ): Promise<EvalCompleteResult & { stopReason: string | null }> => {
      const messages = o.system
        ? [{ role: "system" as const, content: o.system }, ...o.messages]
        : o.messages;
      const requested = o.maxTokens ?? taskMaxTokens(task) ?? null;
      const temperature = o.temperature ?? taskTemperature(task);
      const rec: CallRecord = {
        label: o.label ?? null,
        messages: structuredClone(messages),
        text: "",
        toolCalls: [],
        inputTokens: null,
        outputTokens: null,
        costUsd: 0,
        latencyMs: 0,
        retries: 0,
        error: null,
        max_tokens_requested: requested,
        max_tokens_sent: null,
      };
      calls.push(rec);
      const t0 = performance.now();
      try {
        if (modelId === null) {
          const sent = requested ?? defaultMax;
          rec.max_tokens_sent = sent;
          const r = await freeCall({
            messages,
            maxTokens: sent,
            ...(temperature === undefined ? {} : { temperature }),
            ...(o.tools ? { tools: o.tools } : {}),
            ...(taskTimeoutMs(task) ? { timeoutMs: taskTimeoutMs(task) } : {}),
            links: freeLinks,
            env: freeEnv,
            app,
            signal: controller.signal,
            fetchImpl: netFetch,
          });
          links.push(r.linkId);
          Object.assign(rec, {
            text: r.text,
            toolCalls: r.toolCalls,
            inputTokens: r.inputTokens,
            outputTokens: r.outputTokens,
          });
          add(r.inputTokens, r.outputTokens);
          return {
            text: r.text,
            toolCalls: r.toolCalls,
            usage: { inputTokens: r.inputTokens, outputTokens: r.outputTokens },
            model,
            stopReason: null,
          };
        }
        if (temperature !== undefined) temperatureIgnored = true;
        const short = (requested ?? defaultMax) < minClaude;
        const effort: EvalEffort = options.effort ?? (short ? "low" : "medium");
        const r = await anthropicCall({
          key: options.anthropicKey as string,
          model: modelId,
          messages,
          maxTokens: requested ?? defaultMax,
          minMaxTokens: minClaude,
          effort,
          ...(o.tools ? { tools: o.tools } : {}),
          ...(o.responseFormat ? { responseFormat: o.responseFormat } : {}),
          budget,
          taskId: task.id,
          beforeReserve: async (worst) => {
            if (cap !== undefined && cost + worst > cap) {
              await budget.refuseTask(worst, cap - cost, modelId);
              throw new TaskCapError(
                `task cost cap: this call could cost up to $${worst.toFixed(4)}, $${Math.max(0, cap - cost).toFixed(4)} of the task's $${cap} is left`,
              );
            }
          },
          signal: controller.signal,
          fetchImpl: netFetch,
          ...(options.sleep ? { sleep: options.sleep } : {}),
          ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
          onSpend: (c, total, capUsd) =>
            log(
              `  ${task.id} ${model}: $${c.toFixed(4)} (total $${total.toFixed(4)} of $${capUsd})`,
            ),
        });
        links.push(`anthropic/${modelId}`);
        cost += r.costUsd;
        retries += r.retries;
        maxRequested = r.maxTokensRequested;
        maxSent = r.maxTokensSent;
        effortSent = effort;
        add(r.inputTokens, r.outputTokens);
        Object.assign(rec, {
          text: r.text,
          toolCalls: r.toolCalls,
          inputTokens: r.inputTokens,
          outputTokens: r.outputTokens,
          costUsd: r.costUsd,
          retries: r.retries,
          max_tokens_sent: r.maxTokensSent,
          error: r.error ?? null,
        });
        if (r.error)
          errors.push({
            message: r.error,
            kind: r.stopReason === "max_tokens" ? "max_tokens" : "empty",
          });
        return {
          text: r.text,
          toolCalls: r.toolCalls,
          usage: { inputTokens: r.inputTokens, outputTokens: r.outputTokens },
          model,
          stopReason: r.stopReason,
        };
      } catch (e) {
        if (e instanceof BudgetExceededError) stop = e;
        rec.error = errorText(e);
        throw e;
      } finally {
        rec.latencyMs = Math.round(performance.now() - t0);
      }
    };

    const route = async (req: ShimRequest): Promise<Response> => {
      const body = req.body;
      const requestedModel = typeof body.model === "string" ? body.model : "";
      if (/x\.ai/i.test(new URL(req.url).hostname) || /grok/i.test(requestedModel)) {
        errors.push({
          message: "a Grok/xAI request was refused by the eval runner",
          kind: "grok_refused",
        });
        return openAIError(403, "refused by the eval runner: Grok is never used");
      }
      const messages = (Array.isArray(body.messages) ? body.messages : []) as ChatMessage[];
      if (modelId === null) {
        // Free arm: the app's own chain and keys, to the real network; only metered here.
        const rec: CallRecord = {
          label: "shim",
          messages: structuredClone(messages),
          text: "",
          toolCalls: [],
          inputTokens: null,
          outputTokens: null,
          costUsd: 0,
          latencyMs: 0,
          retries: 0,
          error: null,
          max_tokens_requested: typeof body.max_tokens === "number" ? body.max_tokens : null,
          max_tokens_sent: typeof body.max_tokens === "number" ? body.max_tokens : null,
        };
        calls.push(rec);
        const t0 = performance.now();
        let res: Response;
        try {
          res = await req.original(req.url, req.init);
        } catch (e) {
          rec.error = errorText(e);
          throw e;
        } finally {
          rec.latencyMs = Math.round(performance.now() - t0);
        }
        try {
          const host = new URL(req.url).hostname;
          links.push(`${host}/${requestedModel}`);
          if (res.ok && !body.stream) {
            const j = (await res.clone().json()) as {
              choices?: Array<{
                message?: {
                  content?: unknown;
                  tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
                };
              }>;
              usage?: { prompt_tokens?: number; completion_tokens?: number };
            };
            const m = j.choices?.[0]?.message;
            rec.text = typeof m?.content === "string" ? m.content : "";
            rec.toolCalls = (m?.tool_calls ?? []).map((c) => ({
              id: c.id,
              name: c.function.name,
              args: c.function.arguments,
            }));
            rec.inputTokens =
              typeof j.usage?.prompt_tokens === "number" ? j.usage.prompt_tokens : null;
            rec.outputTokens =
              typeof j.usage?.completion_tokens === "number" ? j.usage.completion_tokens : null;
            add(rec.inputTokens, rec.outputTokens);
          } else if (!res.ok) {
            rec.error = `HTTP ${res.status}`;
          }
        } catch {
          // Unreadable: the app sees the response as it came.
        }
        return res;
      }
      if (body.stream === true) {
        errors.push({
          message:
            "a streaming request reached the shim; the Claude arms answer non-streaming only",
          kind: "stream_unsupported",
        });
        return openAIError(400, "the eval runner does not stream");
      }
      try {
        const r = await call({
          messages,
          ...(typeof body.max_tokens === "number"
            ? { maxTokens: body.max_tokens }
            : typeof body.max_completion_tokens === "number"
              ? { maxTokens: body.max_completion_tokens }
              : {}),
          ...(Array.isArray(body.tools) ? { tools: body.tools } : {}),
          ...(body.response_format ? { responseFormat: body.response_format } : {}),
          ...(typeof body.temperature === "number" ? { temperature: body.temperature } : {}),
          label: "shim",
        });
        const last = calls[calls.length - 1] as CallRecord;
        return openAIResponse({
          text: r.text,
          toolCalls: r.toolCalls,
          stopReason: r.stopReason,
          inputTokens: last.inputTokens ?? 0,
          outputTokens: last.outputTokens ?? 0,
        });
      } catch (e) {
        if (e instanceof BudgetExceededError) throw e;
        const status = e instanceof AnthropicCallError && e.status ? e.status : 502;
        return openAIError(status, errorText(e));
      }
    };

    const ctx: EvalContext = {
      app,
      taskId: task.id,
      model,
      task,
      taskDir,
      tasksDir,
      now,
      backstops,
      signal: controller.signal,
      complete: async (o) => {
        const r = await call(o);
        return { text: r.text, toolCalls: r.toolCalls, usage: r.usage, model: r.model };
      },
      withClock: (fn) => withClock(now, fn),
      shim: (fn) => withFetchShim(route, () => withClock(now, fn)),
      fixtures: (rel) => readFixture(rel, [taskDir, tasksDir]),
      replayTool: (name, args) => replay.replay(name, args),
      toolLoop: async (o) => {
        const limits = (task.limits ?? {}) as { max_rounds?: unknown };
        const maxRounds =
          o.maxRounds ?? (typeof limits.max_rounds === "number" ? limits.max_rounds : 6);
        const lastToolLess = toolScriptOf(task).final_round_tool_less === true;
        const messages: ChatMessage[] = [
          ...(o.system ? [{ role: "system" as const, content: o.system }] : []),
          ...o.messages,
        ];
        let text = "";
        let rounds = 0;
        while (rounds < maxRounds) {
          rounds++;
          const final = lastToolLess && rounds === maxRounds;
          const r = await ctx.complete({
            messages,
            ...(final ? {} : { tools: o.tools }),
            ...(o.maxTokens ? { maxTokens: o.maxTokens } : {}),
            label: o.label ?? `round-${rounds}`,
          });
          text = r.text;
          if (!r.toolCalls.length || final) break;
          messages.push({
            role: "assistant",
            content: r.text || null,
            tool_calls: r.toolCalls.map((c) => ({
              id: c.id,
              type: "function" as const,
              function: { name: c.name, arguments: c.args },
            })),
          });
          for (const c of r.toolCalls) {
            const res = replay.replay(c.name, c.args);
            messages.push({
              role: "tool",
              tool_call_id: c.id,
              content: typeof res === "string" ? res : JSON.stringify(res),
            });
          }
        }
        return { text, messages, rounds };
      },
    };

    const startedAt = new Date().toISOString();
    const t0 = performance.now();
    let output: EvalRecord["output"] = { answer: "", tool_calls: [] };
    let notes: unknown;
    try {
      if (options.target) {
        const r = await options.target(task, ctx);
        output = normaliseOutput(r, replay.calls);
        if (r && typeof r === "object" && "notes" in r) notes = r.notes;
      } else {
        const r = await ctx.withClock(() =>
          ctx.complete({ messages: directMessages(task, taskDir, tasksDir), label: "direct" }),
        );
        output = { answer: r.text, tool_calls: replay.calls };
      }
    } catch (e) {
      if (e instanceof BudgetExceededError) throw e;
      errors.push({
        message: errorText(e),
        kind:
          e instanceof TaskCapError
            ? "task_cap"
            : e instanceof AnthropicCallError
              ? e.uncertain
                ? "no_reply"
                : "http_error"
              : "failed",
        ...(e instanceof AnthropicCallError && e.status ? { status: e.status } : {}),
      });
    } finally {
      controller.abort();
    }
    // A refusal the app's own code swallowed still stops the run.
    if (stop) throw stop;
    const record: EvalRecord = {
      task_id: task.id,
      model,
      output,
      tokens_in: tokensIn,
      tokens_out: tokensOut,
      tokens: { input: tokensIn, output: tokensOut },
      cost_usd: round(cost),
      latency_ms: Math.round(performance.now() - t0),
      errors,
      retries,
      backstops,
      now: now ?? null,
      calls,
      model_id: modelId,
      link: links,
      started_at: startedAt,
      max_tokens_requested: maxRequested,
      max_tokens_sent: maxSent,
      effort: effortSent,
      temperature_ignored: temperatureIgnored,
      ...(notes === undefined ? {} : { notes }),
    };
    return record;
  };

  const runIds: string[] = [];
  let status: "done" | "failed" | "refused" = "done";
  try {
    for (const [pairIndex, pair] of options.pairs.entries()) {
      const name = pairName(pair);
      const runId = `${runStamp}-${name}${backstops ? "" : "-nobackstops"}`;
      const logFile = join(runsDir, `${runId}.jsonl`);
      const eligible = tasks.filter((t) => pair.every((m) => taskAllows(t, m)));
      for (const t of tasks)
        if (!eligible.includes(t)) {
          result.notForTask.push(`${t.id} (${name})`);
          log(`  ${t.id}: not run on ${name} (the task's models/opus do not include it)`);
        }
      runIds.push(runId);
      await budget.startRun({
        run_id: runId,
        started_at: new Date().toISOString(),
        pair: name,
        tasks: eligible.length,
      });
      const spentBefore = budget.spent();
      log(`pair ${name}: ${eligible.length} task(s), backstops ${backstops ? "on" : "off"}`);
      try {
        for (const task of eligible) {
          const folder = folders.get(task.id) as string;
          const rel = [root, pairIndex === 0 ? "" : name, folder].filter(Boolean).join("/");
          const taskDir = join(tasksDir, folder);
          const now = taskNow(task, taskDir, tasksDir);
          mkdirSync(join(out, rel), { recursive: true });
          const slots = await withFileLock(keyPath, () => {
            const key = readJson<KeyFile>(keyPath) ?? {};
            const have = key[rel];
            const same =
              have && [have.A, have.B].filter(Boolean).sort().join() === [...pair].sort().join();
            if (same) return have as Partial<Record<Slot, EvalModel>>;
            const flip = pair.length === 2 ? coin() : 0;
            const next: Partial<Record<Slot, EvalModel>> =
              pair.length === 1
                ? { A: pair[0] }
                : { A: pair[flip] as EvalModel, B: pair[1 - flip] as EvalModel };
            key[rel] = next;
            writeJsonAtomic(keyPath, key);
            return next;
          });

          const publicErrors: Partial<Record<Slot, unknown>> = {};
          for (const slot of ["A", "B"] as const) {
            const model = slots[slot];
            if (!model) continue;
            const f = (s: string) => `${rel}/${slot}${s}`;
            const done =
              created.has(f(".meta.json")) &&
              readJson<{ done?: boolean }>(join(out, f(".meta.json")))?.done === true;
            if (done && !options.force) {
              result.skipped++;
              log(`  ${rel} ${slot}: already done, skipped (--force runs it again)`);
              continue;
            }
            const record = await runArm(task, model, taskDir, now);
            result.ran++;
            const ok = record.errors.length === 0;
            const pubErrors = record.errors.map((e) => ({
              kind: e.kind,
              ...(e.status ? { status: e.status } : {}),
            }));
            const pubCalls = record.calls.map((c) => ({ ...c, error: c.error ? "failed" : null }));
            try {
              const answer =
                record.output.value !== undefined
                  ? asText(record.output.value)
                  : record.output.answer;
              put(f(".md"), answer);
              // The record without anything that names the arm.
              const pub: Record<string, unknown> = { ...record, errors: pubErrors };
              for (const k of ["model", "model_id", "link", "calls", "notes", "effort"])
                delete pub[k];
              put(f(".json"), JSON.stringify(pub));
              put(f(".calls.json"), JSON.stringify(pubCalls));
              put(
                f(".meta.json"),
                JSON.stringify({
                  latencyMs: record.latency_ms,
                  costUsd: record.cost_usd,
                  inputTokens: record.tokens_in,
                  outputTokens: record.tokens_out,
                  calls: record.calls.length,
                  retries: record.retries,
                  errors: pubErrors,
                  backstops,
                  now: record.now,
                  max_tokens_requested: record.max_tokens_requested,
                  max_tokens_sent: record.max_tokens_sent,
                  temperature_ignored: record.temperature_ignored,
                  done: ok,
                }),
              );
              for (const [kind, map] of [
                ["stage", record.output.stages],
                ["part", record.output.parts],
              ] as const) {
                for (const [k, v] of Object.entries(map ?? {})) {
                  if (!TASK_ID.test(k))
                    throw new Error(`${kind} name ${JSON.stringify(k)} is not a plain name`);
                  put(f(`.${kind}.${k}.${ext(v)}`), asText(v));
                }
              }
              const promptRel = `${rel}/eval-prompt.json`;
              if (
                !existsSync(join(out, promptRel)) ||
                (options.force && created.has(promptRel) && slot === "A")
              ) {
                put(
                  promptRel,
                  JSON.stringify(
                    record.calls.map((c) => ({ label: c.label, messages: c.messages })),
                  ),
                );
              }
            } catch (e) {
              record.errors.push({ message: errorText(e), kind: "write" });
              pubErrors.push({ kind: "write" });
            }
            if (record.errors.length) {
              publicErrors[slot] = pubErrors;
              if (!result.failed.includes(rel)) result.failed.push(rel);
            }
            const line = `${JSON.stringify({ ...record, pair: name, folder: rel, slot })}\n`;
            appendFileSync(logFile, line, { mode: 0o600 });
            appendFileSync(resultsPath, line, { mode: 0o600 });
            log(
              `  ${rel} ${slot}: ${record.errors.length ? `failed (${record.errors.map((e) => e.message).join("; ")})` : "ok"}`,
            );
          }
          const errRel = `${rel}/errors.json`;
          try {
            if (Object.keys(publicErrors).length) put(errRel, JSON.stringify(publicErrors));
            else remove(errRel);
          } catch {
            // A dev's own errors.json stays as it is.
          }
          saveManifest();
        }
        await budget.endRun(
          runId,
          budget.spent() - spentBefore,
          result.failed.length ? "failed" : "done",
        );
      } catch (e) {
        await budget.endRun(
          runId,
          budget.spent() - spentBefore,
          e instanceof BudgetExceededError ? "refused" : "failed",
        );
        throw e;
      }
    }
  } catch (e) {
    saveManifest();
    if (!(e instanceof BudgetExceededError)) throw e;
    status = "refused";
    result.refused = e.message;
    result.exitCode = 3;
    log(e.message);
  } finally {
    if (prevUsageDir === undefined) delete process.env.AI_USAGE_DIR;
    else process.env.AI_USAGE_DIR = prevUsageDir;
  }
  const final = budget.read();
  result.spentUsd = final.spent_usd;
  log(
    `total spent for ${app}: $${final.spent_usd.toFixed(4)} of $${budget.capUsd}${final.uncertain_usd ? ` ($${final.uncertain_usd.toFixed(4)} uncertain)` : ""}${status === "refused" ? " (stopped: budget)" : ""}`,
  );
  if (result.exitCode === 0 && result.failed.length) result.exitCode = 4;
  return result;
}
