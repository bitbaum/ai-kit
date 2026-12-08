/**
 * Scripted tool replay: no live tool is ever called by the runner. Results
 * come from the task's fixtures (Causius' shape):
 * `tools: { available, fixtures: [{ tool, when?, result }], default_result, final_round_tool_less }`.
 * The first fixture for the tool whose `when` (a regex over the JSON of the
 * arguments) matches wins; else `default_result`; else an error result.
 */
export interface ToolFixture {
  tool: string;
  /** Regex source, tested against JSON.stringify(args). */
  when?: string;
  result: unknown;
}

export interface ToolScript {
  available?: string[];
  fixtures?: ToolFixture[];
  default_result?: unknown;
  final_round_tool_less?: boolean;
}

export interface ReplayedCall {
  name: string;
  args: unknown;
  result: unknown;
}

/** The task's tool script (`task.tools`), or an empty one. */
export function toolScriptOf(task: object): ToolScript {
  const t = (task as { tools?: unknown }).tools;
  return t && typeof t === "object" && !Array.isArray(t) ? (t as ToolScript) : {};
}

/** A replayer bound to one script; `calls` keeps every call in order. */
export function createReplay(script: ToolScript): {
  replay(name: string, args: unknown): unknown;
  calls: ReplayedCall[];
} {
  const calls: ReplayedCall[] = [];
  return {
    calls,
    replay(name: string, args: unknown): unknown {
      let parsed = args;
      if (typeof args === "string") {
        try {
          parsed = JSON.parse(args);
        } catch {
          parsed = args;
        }
      }
      const json = JSON.stringify(parsed ?? {});
      let result: unknown;
      const fixture = (script.fixtures ?? []).find((f) => {
        if (f.tool !== name) return false;
        if (!f.when) return true;
        try {
          return new RegExp(f.when).test(json);
        } catch {
          return false;
        }
      });
      if (fixture) result = fixture.result;
      else if (script.default_result !== undefined) result = script.default_result;
      else
        result = {
          error: `no fixture for tool ${name} and no default_result: the eval runner calls no live tool`,
        };
      calls.push({ name, args: parsed, result });
      return result;
    },
  };
}
