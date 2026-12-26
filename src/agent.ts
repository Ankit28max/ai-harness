import type {
  HistoryItem,
  Provider,
  ToolCall,
  ToolCallResult,
  UsageInfo,
} from "./provider.js";
import { executeTool, TOOL_DEFINITIONS, type ToolContext } from "./tools.js";

export const SYSTEM_INSTRUCTION = [
  "You are a concise, accurate coding assistant working inside a local project workspace.",
  "Use the provided tools to inspect files before answering questions about the project.",
  "Do not guess file contents — read them first.",
  "When you change files, prefer edit_file for small changes and verify your work,",
  "for example by running the project's tests or typecheck with run_command.",
  "Secret files (such as .env) are off-limits and the tools will refuse them.",
].join(" ");

export type AgentEvent =
  | { type: "turn_start"; turn: number }
  | { type: "assistant_text"; turn: number; text: string }
  | { type: "tool_call"; turn: number; call: ToolCall }
  | { type: "tool_result"; turn: number; call: ToolCall; result: Record<string, unknown> }
  | { type: "usage"; turn: number; usage: UsageInfo }
  | { type: "final"; text: string; turns: number }
  | { type: "max_turns"; turns: number }
  | { type: "error"; message: string };

export interface AgentOptions {
  provider: Provider;
  toolContext: ToolContext;
  maxTurns?: number;
  systemInstruction?: string;
  /** Prior conversation (for REPL / UI sessions). Mutated copy is returned. */
  history?: HistoryItem[];
  onEvent?: (event: AgentEvent) => void;
  /** Full history dump per turn (the old verbose behaviour), behind a flag. */
  verbose?: boolean;
  log?: (line: string) => void;
}

export interface AgentResult {
  /** Final assistant text, or a note explaining why the run stopped. */
  text: string;
  completed: boolean;
  turns: number;
  history: HistoryItem[];
  usage: Required<UsageInfo>;
}

const DEFAULT_MAX_TURNS = 10;

/**
 * Run one user prompt through the agent loop:
 * model turn -> execute requested tools -> feed results back -> repeat
 * until the model answers without tool calls or maxTurns is reached.
 */
export async function runAgent(
  userPrompt: string,
  options: AgentOptions,
): Promise<AgentResult> {
  const maxTurns = options.maxTurns ?? DEFAULT_MAX_TURNS;
  const history: HistoryItem[] = [...(options.history ?? [])];
  history.push({ role: "user", text: userPrompt });
  const usage: Required<UsageInfo> = {
    promptTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
  };
  const emit = (event: AgentEvent): void => options.onEvent?.(event);

  let turn = 0;
  while (turn < maxTurns) {
    turn += 1;
    emit({ type: "turn_start", turn });
    if (options.verbose) {
      options.log?.(
        `\n========== TURN ${turn}: history sent to ${options.provider.model} ==========\n` +
          JSON.stringify(history, null, 2),
      );
    }

    let providerTurn;
    try {
      providerTurn = await options.provider.generate({
        systemInstruction: options.systemInstruction ?? SYSTEM_INSTRUCTION,
        history,
        tools: TOOL_DEFINITIONS,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      emit({ type: "error", message });
      throw new Error(`Provider error (${options.provider.name}): ${message}`);
    }

    if (providerTurn.usage) {
      usage.promptTokens += providerTurn.usage.promptTokens ?? 0;
      usage.outputTokens += providerTurn.usage.outputTokens ?? 0;
      usage.totalTokens += providerTurn.usage.totalTokens ?? 0;
      emit({ type: "usage", turn, usage: providerTurn.usage });
    }

    history.push({
      role: "assistant",
      text: providerTurn.text,
      toolCalls: providerTurn.toolCalls,
      raw: providerTurn.raw,
    });

    if (providerTurn.toolCalls.length === 0) {
      const text = providerTurn.text ?? "(empty response)";
      emit({ type: "final", text, turns: turn });
      return { text, completed: true, turns: turn, history, usage };
    }

    if (providerTurn.text) {
      emit({ type: "assistant_text", turn, text: providerTurn.text });
    }

    const results: ToolCallResult[] = [];
    for (const call of providerTurn.toolCalls) {
      emit({ type: "tool_call", turn, call });
      const result = await executeTool(call.name, call.args, options.toolContext);
      emit({ type: "tool_result", turn, call, result });
      results.push({ id: call.id, name: call.name, result });
    }
    history.push({ role: "tool", results });
  }

  emit({ type: "max_turns", turns: turn });
  return {
    text: `Stopped after reaching the maximum of ${maxTurns} turns. ` +
      "Increase it with --max-turns if the task needs more steps.",
    completed: false,
    turns: turn,
    history,
    usage,
  };
}
