import {
  GoogleGenAI,
  Type,
  type Content,
  type FunctionDeclaration,
  type Part,
} from "@google/genai";
import type { ToolDefinition, ToolResult } from "./tools.js";

/**
 * Provider abstraction.
 *
 * The agent loop talks to a Provider in provider-neutral terms. The Gemini
 * provider translates to/from @google/genai types (preserving the model's
 * exact Content turn, including thought signatures, via `raw`), and the
 * mock provider runs fully offline so the harness — CLI, UI and tests —
 * works without an API key.
 */

export interface ToolCall {
  id?: string;
  name: string;
  args: Record<string, unknown>;
}

export interface ToolCallResult {
  id?: string;
  name: string;
  result: ToolResult;
}

export type HistoryItem =
  | { role: "user"; text: string }
  | {
      role: "assistant";
      text?: string;
      toolCalls: ToolCall[];
      /** Provider-native turn to replay verbatim (Gemini Content). */
      raw?: unknown;
    }
  | { role: "tool"; results: ToolCallResult[] };

export interface UsageInfo {
  promptTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export interface ProviderTurn {
  text?: string;
  toolCalls: ToolCall[];
  raw?: unknown;
  usage?: UsageInfo;
}

export interface Provider {
  readonly name: string;
  readonly model: string;
  generate(input: {
    systemInstruction: string;
    history: HistoryItem[];
    tools: ToolDefinition[];
  }): Promise<ProviderTurn>;
}

// ---------------------------------------------------------------------------
// Gemini provider
// ---------------------------------------------------------------------------

function toFunctionDeclaration(tool: ToolDefinition): FunctionDeclaration {
  const convert = (schema: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = { ...schema };
    const type = schema["type"];
    if (type === "object") out["type"] = Type.OBJECT;
    else if (type === "string") out["type"] = Type.STRING;
    else if (type === "number") out["type"] = Type.NUMBER;
    else if (type === "boolean") out["type"] = Type.BOOLEAN;
    else if (type === "array") out["type"] = Type.ARRAY;
    const properties = schema["properties"];
    if (properties && typeof properties === "object") {
      const converted: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(properties as Record<string, unknown>)) {
        converted[key] =
          value && typeof value === "object"
            ? convert(value as Record<string, unknown>)
            : value;
      }
      out["properties"] = converted;
    }
    return out;
  };
  return {
    name: tool.name,
    description: tool.description,
    parameters: convert(
      tool.parameters as unknown as Record<string, unknown>,
    ) as FunctionDeclaration["parameters"],
  };
}

function historyToContents(history: HistoryItem[]): Content[] {
  const contents: Content[] = [];
  for (const item of history) {
    if (item.role === "user") {
      contents.push({ role: "user", parts: [{ text: item.text }] });
    } else if (item.role === "assistant") {
      if (item.raw) {
        contents.push(item.raw as Content);
      } else {
        const parts: Part[] = [];
        if (item.text) parts.push({ text: item.text });
        for (const call of item.toolCalls) {
          parts.push({
            functionCall: {
              ...(call.id ? { id: call.id } : {}),
              name: call.name,
              args: call.args,
            },
          });
        }
        contents.push({ role: "model", parts });
      }
    } else {
      contents.push({
        role: "user",
        parts: item.results.map((entry) => ({
          functionResponse: {
            ...(entry.id ? { id: entry.id } : {}),
            name: entry.name,
            response: entry.result,
          },
        })),
      });
    }
  }
  return contents;
}

export class GeminiProvider implements Provider {
  readonly name = "gemini";
  readonly model: string;
  private readonly ai: GoogleGenAI;

  constructor(apiKey: string, model: string) {
    this.ai = new GoogleGenAI({ apiKey });
    this.model = model;
  }

  async generate(input: {
    systemInstruction: string;
    history: HistoryItem[];
    tools: ToolDefinition[];
  }): Promise<ProviderTurn> {
    const response = await this.ai.models.generateContent({
      model: this.model,
      contents: historyToContents(input.history),
      config: {
        systemInstruction: input.systemInstruction,
        tools: [{ functionDeclarations: input.tools.map(toFunctionDeclaration) }],
      },
    });

    const modelContent = response.candidates?.[0]?.content;
    if (!modelContent) {
      throw new Error("Gemini returned no content candidate.");
    }

    const toolCalls: ToolCall[] = (response.functionCalls ?? []).map((call) => ({
      ...(call.id ? { id: call.id } : {}),
      name: call.name ?? "unknown",
      args: (call.args ?? {}) as Record<string, unknown>,
    }));

    const usage = response.usageMetadata;
    return {
      text: response.text || undefined,
      toolCalls,
      raw: modelContent,
      usage: usage
        ? {
            promptTokens: usage.promptTokenCount,
            outputTokens: usage.candidatesTokenCount,
            totalTokens: usage.totalTokenCount,
          }
        : undefined,
    };
  }
}

// ---------------------------------------------------------------------------
// Mock provider (offline, deterministic)
// ---------------------------------------------------------------------------

export type MockScript = (
  input: { systemInstruction: string; history: HistoryItem[]; tools: ToolDefinition[] },
  turnIndex: number,
) => ProviderTurn;

/**
 * Offline provider for demos and tests.
 *
 * Default behaviour: on the first turn of a conversation it lists the
 * workspace root, then answers with a summary of what it found. A custom
 * script can be injected for tests.
 */
export class MockProvider implements Provider {
  readonly name = "mock";
  readonly model = "mock-1";
  private turnIndex = 0;
  private readonly script: MockScript | undefined;

  constructor(script?: MockScript) {
    this.script = script;
  }

  async generate(input: {
    systemInstruction: string;
    history: HistoryItem[];
    tools: ToolDefinition[];
  }): Promise<ProviderTurn> {
    const turn = this.turnIndex;
    this.turnIndex += 1;
    if (this.script) return this.script(input, turn);

    const last = input.history[input.history.length - 1];
    if (last?.role === "tool") {
      const listing = last.results.find((r) => r.name === "list_files");
      if (listing) {
        const entries = (listing.result["entries"] as string[] | undefined) ?? [];
        const shown = entries.slice(0, 20).join(", ");
        return {
          text:
            `Mock provider (offline demo — no API key used).\n\n` +
            `I listed the workspace root and found ${entries.length} entries` +
            (shown ? `: ${shown}${entries.length > 20 ? ", …" : ""}.` : ".") +
            `\n\nTry asking me to "write a demo file" or "run a command" to see ` +
            `the approval flow, or set GEMINI_API_KEY in .env and drop --mock ` +
            `to run the real model.`,
          toolCalls: [],
          usage: { promptTokens: 0, outputTokens: 0, totalTokens: 0 },
        };
      }
      const summary = last.results
        .map((r) =>
          typeof r.result["error"] === "string"
            ? `${r.name} failed: ${r.result["error"]}`
            : `${r.name} succeeded.`,
        )
        .join(" ");
      return {
        text: `Mock provider (offline demo — no API key used).\n\n${summary}`,
        toolCalls: [],
        usage: { promptTokens: 0, outputTokens: 0, totalTokens: 0 },
      };
    }

    // Demo intents so the approval flow can be tried without an API key.
    const prompt = last?.role === "user" ? last.text.toLowerCase() : "";
    if (/\b(write|create)\b.*\b(demo|file)\b/.test(prompt)) {
      return {
        toolCalls: [
          {
            id: "mock-call-write",
            name: "write_file",
            args: {
              path: "mock-demo.txt",
              content:
                "Created by the ai-harness mock provider.\n" +
                "Delete me any time — I exist to demo the approval flow.\n",
              overwrite: true,
            },
          },
        ],
        usage: { promptTokens: 0, outputTokens: 0, totalTokens: 0 },
      };
    }
    if (/\brun\b.*\bcommand\b/.test(prompt)) {
      return {
        toolCalls: [
          {
            id: "mock-call-run",
            name: "run_command",
            args: { command: "echo hello from ai-harness mock" },
          },
        ],
        usage: { promptTokens: 0, outputTokens: 0, totalTokens: 0 },
      };
    }

    return {
      toolCalls: [{ id: "mock-call-1", name: "list_files", args: { path: "." } }],
      usage: { promptTokens: 0, outputTokens: 0, totalTokens: 0 },
    };
  }
}
