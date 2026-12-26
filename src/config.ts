import path from "node:path";
import { GeminiProvider, MockProvider, type Provider } from "./provider.js";

export interface HarnessConfig {
  provider: Provider;
  mock: boolean;
  model: string;
  maxTurns: number;
  workspaceRoot: string;
  verbose: boolean;
  allowCommands: boolean;
}

export interface ConfigOverrides {
  mock?: boolean;
  model?: string;
  maxTurns?: number;
  workspace?: string;
  verbose?: boolean;
  allowCommands?: boolean;
}

export const DEFAULT_MODEL = "gemini-2.5-flash";
export const DEFAULT_MAX_TURNS = 10;

/**
 * Resolve configuration from CLI flags, then environment, then defaults.
 *
 * Environment:
 * - GEMINI_API_KEY (or GOOGLE_API_KEY): required unless mock mode.
 * - GEMINI_MODEL: model name (default gemini-2.5-flash).
 * - AGENT_MAX_TURNS, AGENT_WORKSPACE, AGENT_MOCK=1, AGENT_ALLOW_COMMANDS=1.
 */
export function resolveConfig(overrides: ConfigOverrides = {}): HarnessConfig {
  const mock =
    overrides.mock ?? (process.env.AGENT_MOCK === "1" || process.env.AGENT_MOCK === "true");
  const model = overrides.model ?? process.env.GEMINI_MODEL ?? DEFAULT_MODEL;
  const envMaxTurns = Number(process.env.AGENT_MAX_TURNS);
  const maxTurns =
    overrides.maxTurns ??
    (Number.isFinite(envMaxTurns) && envMaxTurns > 0 ? envMaxTurns : DEFAULT_MAX_TURNS);
  const workspaceRoot = path.resolve(
    overrides.workspace ?? process.env.AGENT_WORKSPACE ?? process.cwd(),
  );
  const allowCommands =
    overrides.allowCommands ??
    (process.env.AGENT_ALLOW_COMMANDS === "1" ||
      process.env.AGENT_ALLOW_COMMANDS === "true");

  let provider: Provider;
  if (mock) {
    provider = new MockProvider();
  } else {
    const apiKey = process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY;
    if (!apiKey) {
      throw new Error(
        "GEMINI_API_KEY is not set. Add it to your .env file (see .env.example), " +
          "or run with --mock to try the harness offline.",
      );
    }
    provider = new GeminiProvider(apiKey, model);
  }

  return {
    provider,
    mock,
    model: provider.model,
    maxTurns,
    workspaceRoot,
    verbose: overrides.verbose ?? false,
    allowCommands,
  };
}
