/**
 * `@bitbaum/ai-kit/eval`: the offline eval runner's programmatic API.
 * The CLI is `ai-kit eval` (src/cli.ts). See README "Offline eval runner".
 */
export {
  defineEvalTarget,
  runEval,
  pairName,
  isEvalModel,
  normaliseOutput,
  EVAL_MODELS,
  type EvalModel,
  type EvalContext,
  type EvalCompleteOptions,
  type EvalCompleteResult,
  type EvalToolLoopOptions,
  type EvalTarget,
  type EvalTargetResult,
  type EvalRecord,
  type RunEvalOptions,
  type RunEvalResult,
} from "./run.js";
export {
  parseTasks,
  loadTasks,
  directMessages,
  evalModelOf,
  taskFolder,
  taskModels,
  taskAllows,
  taskMaxTokens,
  taskTimeoutMs,
  taskCostCap,
  taskTemperature,
  EvalUsageError,
  type EvalTask,
} from "./tasks.js";
export {
  loadEvalKey,
  parseEnvText,
  readEnvFile,
  EvalKeyError,
  EVAL_KEY_ENV,
  EVAL_KEY_DIR,
  type LoadEvalKeyOptions,
} from "./keys.js";
export {
  EvalBudget,
  BudgetExceededError,
  EVAL_CAP_USD,
  LOCK_STALE_MS,
  estimateInputTokens,
  pessimisticCost,
  withFileLock,
  type SpendFile,
  type SpendEntry,
  type SpendRun,
  type Reservation,
} from "./budget.js";
export {
  anthropicCall,
  toAnthropicBody,
  toAnthropicTools,
  AnthropicCallError,
  TaskCapError,
  ANTHROPIC_URL,
  ANTHROPIC_VERSION,
  DEFAULT_EVAL_MAX_TOKENS,
  DEFAULT_MIN_CLAUDE_TOKENS,
  type EvalEffort,
  type AnthropicCallOptions,
  type AnthropicCallResult,
} from "./anthropic.js";
export { taskNow, withClock } from "./clock.js";
export {
  createReplay,
  toolScriptOf,
  type ToolFixture,
  type ToolScript,
  type ReplayedCall,
} from "./tools.js";
export {
  withFetchShim,
  isChatCompletions,
  openAIResponse,
  openAIError,
  type ShimRequest,
  type ShimRoute,
} from "./shim.js";
export { isGrokLink, evalFreeLinks, freeArmEnv } from "./free.js";
export { redact } from "./redact.js";
