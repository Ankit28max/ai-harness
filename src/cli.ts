import "dotenv/config";
import readline from "node:readline";
import { runAgent, type AgentEvent } from "./agent.js";
import { resolveConfig, type ConfigOverrides } from "./config.js";
import type { HistoryItem } from "./provider.js";
import { truncateText } from "./text.js";
import type { ToolContext } from "./tools.js";
import { WorkspaceGuard } from "./workspace.js";

export interface CliOptions extends ConfigOverrides {
  prompt: string;
  help: boolean;
  ui: boolean;
  port?: number;
}

export const HELP = `ai-harness — a small, safe coding-agent harness (Gemini + tools)

Usage:
  pnpm start "<prompt>"          Run one prompt and exit
  pnpm start                     Interactive REPL (in a terminal)
  pnpm ui                        Start the local web dashboard
  pnpm start --ui [--port N]     Same, via flag

Options:
  --mock                 Use the offline mock provider (no API key needed)
  --model <name>         Gemini model (default: GEMINI_MODEL or gemini-2.5-flash)
  --max-turns <n>        Maximum agent turns per prompt (default 10)
  --workspace <dir>      Workspace root the tools are sandboxed to (default: cwd)
  -C <dir>               Alias for --workspace
  --allow-commands       Run shell commands without asking (denylist still applies)
  --yes                  Alias for --allow-commands
  --verbose              Dump the full conversation history every turn (debug)
  --ui                   Start the web dashboard instead of the CLI
  --port <n>             Dashboard port (default 4317)
  -h, --help             Show this help

Environment:
  GEMINI_API_KEY         Required unless --mock (GOOGLE_API_KEY also works)
  GEMINI_MODEL, AGENT_MAX_TURNS, AGENT_WORKSPACE, AGENT_MOCK=1,
  AGENT_ALLOW_COMMANDS=1

Safety:
  Tools are sandboxed to the workspace (symlink escapes and secret files
  such as .env are refused). Shell commands ask for approval in a terminal
  and are refused in non-interactive runs unless --allow-commands is set.

Examples:
  pnpm start "What does this project do?"
  pnpm start --mock "hello"
  pnpm start --workspace ../other-project "Add a README"
  pnpm ui --mock
`;

export function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = { prompt: "", help: false, ui: false };
  const positional: string[] = [];

  const takeValue = (flag: string, index: number): string => {
    const value = argv[index + 1];
    if (value === undefined) throw new Error(`Flag ${flag} needs a value.`);
    return value;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    switch (arg) {
      case "-h":
      case "--help":
        options.help = true;
        break;
      case "--mock":
        options.mock = true;
        break;
      case "--verbose":
        options.verbose = true;
        break;
      case "--allow-commands":
      case "--yes":
        options.allowCommands = true;
        break;
      case "--ui":
        options.ui = true;
        break;
      case "--model":
        options.model = takeValue(arg, i);
        i += 1;
        break;
      case "--workspace":
      case "-C":
        options.workspace = takeValue(arg, i);
        i += 1;
        break;
      case "--max-turns": {
        const value = Number(takeValue(arg, i));
        if (!Number.isInteger(value) || value < 1) {
          throw new Error("--max-turns must be a positive integer.");
        }
        options.maxTurns = value;
        i += 1;
        break;
      }
      case "--port": {
        const value = Number(takeValue(arg, i));
        if (!Number.isInteger(value) || value < 1 || value > 65535) {
          throw new Error("--port must be an integer between 1 and 65535.");
        }
        options.port = value;
        i += 1;
        break;
      }
      default:
        if (arg.startsWith("--model=")) options.model = arg.slice("--model=".length);
        else if (arg.startsWith("--workspace=")) options.workspace = arg.slice("--workspace=".length);
        else if (arg.startsWith("--max-turns=")) {
          const value = Number(arg.slice("--max-turns=".length));
          if (!Number.isInteger(value) || value < 1) {
            throw new Error("--max-turns must be a positive integer.");
          }
          options.maxTurns = value;
        } else if (arg.startsWith("--port=")) {
          const value = Number(arg.slice("--port=".length));
          if (!Number.isInteger(value) || value < 1 || value > 65535) {
            throw new Error("--port must be an integer between 1 and 65535.");
          }
          options.port = value;
        } else if (arg.startsWith("-") && arg !== "-") {
          throw new Error(`Unknown flag: ${arg}. Run with --help for usage.`);
        } else {
          positional.push(arg);
        }
    }
  }

  options.prompt = positional.join(" ").trim();
  return options;
}

function printEvent(event: AgentEvent, verbose: boolean): void {
  switch (event.type) {
    case "tool_call": {
      const args = truncateText(JSON.stringify(event.call.args), 300).text;
      console.error(`[tool] ${event.call.name}(${args})`);
      break;
    }
    case "tool_result": {
      if (verbose) {
        console.error(
          `[result] ${event.call.name}: ${truncateText(JSON.stringify(event.result), 2000).text}`,
        );
      } else if (typeof event.result["error"] === "string") {
        console.error(`[result] ${event.call.name} error: ${event.result["error"]}`);
      }
      break;
    }
    case "assistant_text":
      console.error(event.text);
      break;
    case "usage":
      if (verbose && event.usage.totalTokens !== undefined) {
        console.error(
          `[usage] prompt=${event.usage.promptTokens ?? "?"} ` +
            `output=${event.usage.outputTokens ?? "?"} total=${event.usage.totalTokens}`,
        );
      }
      break;
    default:
      break;
  }
}

/** Approval prompt on the terminal; undefined when stdin is not a TTY. */
function makeApprover(
  rl: readline.Interface | undefined,
): ToolContext["approveCommand"] {
  if (!process.stdin.isTTY) return undefined;
  return async (command: string, cwd: string): Promise<boolean> => {
    const question = `\nRun command in ${cwd}?\n  ${command}\nApprove? [y/N] `;
    if (rl) {
      const answer = await new Promise<string>((resolve) => rl.question(question, resolve));
      return /^y(es)?$/i.test(answer.trim());
    }
    const temp = readline.createInterface({ input: process.stdin, output: process.stderr });
    try {
      const answer = await new Promise<string>((resolve) => temp.question(question, resolve));
      return /^y(es)?$/i.test(answer.trim());
    } finally {
      temp.close();
    }
  };
}

async function runOnce(
  prompt: string,
  options: CliOptions,
  history: HistoryItem[],
  rl?: readline.Interface,
): Promise<{ history: HistoryItem[]; completed: boolean }> {
  const config = resolveConfig(options);
  const toolContext: ToolContext = {
    workspace: new WorkspaceGuard(config.workspaceRoot),
    allowCommands: config.allowCommands,
    approveCommand: makeApprover(rl),
  };
  const result = await runAgent(prompt, {
    provider: config.provider,
    toolContext,
    maxTurns: config.maxTurns,
    history,
    verbose: config.verbose,
    log: (line) => console.error(line),
    onEvent: (event) => printEvent(event, config.verbose),
  });
  console.log(`\n${result.text}`);
  if (result.usage.totalTokens > 0) {
    console.error(
      `\n[usage] ${result.usage.totalTokens} tokens over ${result.turns} turn(s)`,
    );
  }
  return { history: result.history, completed: result.completed };
}

async function runRepl(options: CliOptions): Promise<void> {
  const config = resolveConfig(options);
  console.error(
    `ai-harness REPL — provider=${config.provider.name} model=${config.model} ` +
      `workspace=${config.workspaceRoot}`,
  );
  console.error("Type a prompt, /help for commands, /exit to quit.\n");
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  let history: HistoryItem[] = [];
  try {
    for (;;) {
      const line = await new Promise<string | null>((resolve) => {
        rl.question("you> ", (answer) => resolve(answer));
        rl.once("close", () => resolve(null));
      });
      if (line === null) break;
      const prompt = line.trim();
      if (!prompt) continue;
      if (prompt === "/exit" || prompt === "/quit") break;
      if (prompt === "/help") {
        console.error("Commands: /exit, /quit, /clear (forget history), /help");
        continue;
      }
      if (prompt === "/clear") {
        history = [];
        console.error("History cleared.");
        continue;
      }
      try {
        const outcome = await runOnce(prompt, options, history, rl);
        history = outcome.history;
      } catch (err) {
        console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      }
      console.error("");
    }
  } finally {
    rl.close();
  }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  let options: CliOptions;
  try {
    options = parseArgs(argv);
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  if (options.help) {
    console.log(HELP);
    return 0;
  }

  try {
    if (options.ui) {
      const { startUiServer } = await import("./ui-server.js");
      await startUiServer(options);
      return 0;
    }
    if (options.prompt) {
      const { completed } = await runOnce(options.prompt, options, []);
      return completed ? 0 : 2;
    }
    if (process.stdin.isTTY) {
      await runRepl(options);
      return 0;
    }
    console.error(HELP);
    return 1;
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
