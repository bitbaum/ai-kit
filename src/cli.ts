#!/usr/bin/env node
/**
 * `ai-kit` command line. One subcommand: `eval` (README "Offline eval runner").
 * Exit codes: 0 ok, 2 usage, 3 budget refused, 4 some task failed.
 */
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { BudgetExceededError, EVAL_CAP_USD } from "./eval/budget.js";
import { EVAL_KEY_ENV, EvalKeyError, loadEvalKey, readEnvFile } from "./eval/keys.js";
import { errorText } from "./eval/redact.js";
import { runEval, type EvalTarget } from "./eval/run.js";
import { evalModelOf, EvalUsageError, loadTasks, type EvalModel } from "./eval/tasks.js";

export const USAGE = `Usage: ai-kit eval --app <app> (--tasks <tasks.jsonl> | --out <dir>) (--pair <a>:<b> ... | --model <m>) [options]

Models: free (the free chain, never Grok), sonnet (claude-sonnet), opus (claude-opus).

  --app <app>              app name; key file /etc/bitbaum/eval/<app>.env, budget per app
  --tasks <file>           JSONL, one task per line; only "id" is required (default <out>/tasks.jsonl)
  --out <dir>              results and spend.json (default: the folder of --tasks)
  --target <mod>#<exp>     the app's adapter (default export when #<exp> is left out);
                           without it each task is sent as one call (messages, messages_file,
                           prompt + system, input.question)
  --pair <a>:<b>           run both arms on every task that allows them, blind A/B (repeatable)
  --model <m>              one-arm run instead of a pair
  --backstops on|off       tell the adapter to keep the app's own checks on (default on);
                           off writes under <out>/nobackstops/
  --max-tokens <n>         default max_tokens per call (4096; the call's and the task's win)
  --min-claude-tokens <n>  the least max_tokens a Claude arm sends (default 2048)
  --effort low|medium|high Claude output_config.effort (default medium; low for tasks capped
                           below --min-claude-tokens)
  --only <id,id>           run only these task ids
  --env-file <path>        KEY=VALUE provider keys for the free arm (never evaluated, never echoed)
  --key-file <path>        instead of /etc/bitbaum/eval/<app>.env (must be chmod 600)
  --free-prefix <P>        env prefix of the kit's free chain (default AI)
  --cap-usd <n>            lower the $${EVAL_CAP_USD} cap for this run (never raise it)
  --force                  run arms again that already have output
  --dry-run                load tasks and target, print the plan and worst case, call nothing
  -h, --help               this text

Exit codes: 0 ok, 2 usage, 3 budget refused, 4 some task failed.`;

class Usage extends Error {}

function parsePair(s: string): [EvalModel, EvalModel] {
  const parts = s.split(":");
  const a = parts.length === 2 ? evalModelOf(parts[0] as string) : null;
  const b = parts.length === 2 ? evalModelOf(parts[1] as string) : null;
  if (!a || !b) throw new Usage(`--pair ${s}: expected <a>:<b> from free, sonnet, opus`);
  return [a, b];
}

async function loadTarget(spec: string): Promise<EvalTarget> {
  const hash = spec.lastIndexOf("#");
  const file = hash > 0 ? spec.slice(0, hash) : spec;
  const name = hash > 0 ? spec.slice(hash + 1) : "default";
  let mod: Record<string, unknown>;
  try {
    mod = (await import(pathToFileURL(resolve(file)).href)) as Record<string, unknown>;
  } catch (e) {
    throw new Usage(`cannot load target ${file}: ${errorText(e)}`);
  }
  const fn = mod[name];
  if (typeof fn !== "function") throw new Usage(`target ${file} has no function export "${name}"`);
  return fn as EvalTarget;
}

/** Run the CLI with `argv` (without node and script). Returns the exit code. */
export async function main(
  argv: string[],
  io = { out: console.log, err: console.error },
): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === "-h" || command === "--help" || command === "help") {
    io.out(USAGE);
    return command ? 0 : 2;
  }
  if (command !== "eval") {
    io.err(`unknown command ${command}\n\n${USAGE}`);
    return 2;
  }
  try {
    const { values } = parseArgs({
      args: rest,
      strict: true,
      options: {
        app: { type: "string" },
        tasks: { type: "string" },
        target: { type: "string" },
        pair: { type: "string", multiple: true },
        model: { type: "string" },
        out: { type: "string" },
        "max-tokens": { type: "string" },
        only: { type: "string" },
        "env-file": { type: "string" },
        "key-file": { type: "string" },
        "free-prefix": { type: "string" },
        "cap-usd": { type: "string" },
        force: { type: "boolean" },
        "dry-run": { type: "boolean" },
        backstops: { type: "string" },
        "min-claude-tokens": { type: "string" },
        effort: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
    if (values.help) {
      io.out(USAGE);
      return 0;
    }
    if (!values.app) throw new Usage("--app is required");
    if (!values.tasks && !values.out) throw new Usage("give --tasks or --out");
    const tasksPath = resolve(values.tasks ?? join(values.out as string, "tasks.jsonl"));
    const outDir = resolve(values.out ?? dirname(tasksPath));
    if (values.backstops !== undefined && values.backstops !== "on" && values.backstops !== "off") {
      throw new Usage("--backstops on|off");
    }
    if (values.effort !== undefined && !["low", "medium", "high"].includes(values.effort)) {
      throw new Usage("--effort low|medium|high");
    }
    const pairs: Array<[EvalModel] | [EvalModel, EvalModel]> = (values.pair ?? []).map(parsePair);
    if (values.model) {
      const m = evalModelOf(values.model);
      if (!m) throw new Usage(`--model ${values.model}: free, sonnet or opus`);
      pairs.push([m]);
    }
    if (pairs.length === 0) throw new Usage("give --pair <a>:<b> or --model <m>");
    const num = (flag: string, v: string | undefined) => {
      if (v === undefined) return undefined;
      const n = Number(v);
      if (!Number.isFinite(n) || n <= 0) throw new Usage(`${flag} must be a positive number`);
      return n;
    };
    const maxTokens = num("--max-tokens", values["max-tokens"]);
    if (maxTokens !== undefined && !Number.isInteger(maxTokens))
      throw new Usage("--max-tokens must be an integer");
    const minClaude = num("--min-claude-tokens", values["min-claude-tokens"]);
    if (minClaude !== undefined && !Number.isInteger(minClaude))
      throw new Usage("--min-claude-tokens must be an integer");
    const capUsd = num("--cap-usd", values["cap-usd"]);
    if (capUsd !== undefined && capUsd > EVAL_CAP_USD)
      throw new Usage(`--cap-usd can only lower the $${EVAL_CAP_USD} cap`);

    const tasks = loadTasks(tasksPath);
    const target = values.target ? await loadTarget(values.target) : undefined;
    const dryRun = values["dry-run"] === true;
    const needsKey = pairs.some((p) => p.some((m) => m !== "free"));

    let anthropicKey: string | undefined;
    if (needsKey && !dryRun) {
      anthropicKey = loadEvalKey({
        app: values.app,
        env: process.env,
        ...(values["key-file"] ? { keyFile: values["key-file"] } : {}),
      });
    }
    // Keep the key out of the environment any target code can read.
    delete process.env[EVAL_KEY_ENV];
    const env: Record<string, string | undefined> = { ...process.env };
    if (values["env-file"]) {
      let extra: Record<string, string>;
      try {
        extra = readEnvFile(values["env-file"]);
      } catch {
        throw new Usage(`cannot read --env-file ${values["env-file"]}`);
      }
      delete extra[EVAL_KEY_ENV];
      Object.assign(env, extra);
    }

    const result = await runEval({
      app: values.app,
      tasks,
      pairs,
      out: outDir,
      tasksDir: dirname(tasksPath),
      backstops: values.backstops !== "off",
      ...(minClaude ? { minClaudeTokens: minClaude } : {}),
      ...(values.effort ? { effort: values.effort as "low" | "medium" | "high" } : {}),
      ...(target ? { target } : {}),
      ...(maxTokens ? { maxTokens } : {}),
      ...(values.only
        ? {
            only: values.only
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean),
          }
        : {}),
      env,
      ...(values["free-prefix"] ? { freePrefix: values["free-prefix"] } : {}),
      ...(anthropicKey ? { anthropicKey } : {}),
      ...(capUsd ? { capUsd } : {}),
      dryRun,
      force: values.force === true,
      log: (line) => io.out(line),
    });
    if (result.failed.length) io.err(`failed: ${result.failed.join(", ")}`);
    return result.exitCode;
  } catch (e) {
    if (
      e instanceof Usage ||
      e instanceof EvalUsageError ||
      e instanceof EvalKeyError ||
      (e as { code?: string })?.code?.startsWith?.("ERR_PARSE_ARGS")
    ) {
      io.err(`${errorText(e)}\n\nai-kit eval --help for usage`);
      return 2;
    }
    if (e instanceof BudgetExceededError) {
      io.err(errorText(e));
      return 3;
    }
    io.err(errorText(e));
    return 1;
  }
}

const invoked = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
// Also when run through a symlink (npm's .bin/ai-kit): compare real paths.
async function isMain(): Promise<boolean> {
  if (invoked === import.meta.url) return true;
  try {
    const { realpathSync } = await import("node:fs");
    return pathToFileURL(realpathSync(process.argv[1] as string)).href === import.meta.url;
  } catch {
    return false;
  }
}

if (await isMain()) {
  process.exitCode = await main(process.argv.slice(2));
}
