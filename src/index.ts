import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import {
  GoogleGenAI,
  Type,
  type Content,
  type FunctionDeclaration,
  type Part,
} from "@google/genai";
import { z } from "zod";

const MODEL = process.env.GEMINI_MODEL ?? "gemini-2.5-flash";
const MAX_TURNS = 10;
const WORKSPACE_ROOT = path.resolve(process.cwd());

const SYSTEM_INSTRUCTION = [
  "You are a concise, accurate coding assistant working inside a local project workspace.",
  "Use the provided read-only tools to inspect files before answering questions about the project.",
  "Do not guess file contents—read them first.",
].join(" ");

// --- 1. Workspace Path Guard ---

async function resolveWorkspacePath(inputPath: string): Promise<string> {
  const realRoot = await fs.realpath(WORKSPACE_ROOT);
  const candidate = path.resolve(realRoot, inputPath);

  const lexicalRelative = path.relative(realRoot, candidate);
  if (lexicalRelative.startsWith("..") || path.isAbsolute(lexicalRelative)) {
    throw new Error(`Access denied: "${inputPath}" resolves outside the workspace.`);
  }

  // Re-check after resolving symlinks so a symlink inside the workspace can't escape it.
  const realTarget = await fs.realpath(candidate);
  const realRelative = path.relative(realRoot, realTarget);
  if (realRelative.startsWith("..") || path.isAbsolute(realRelative)) {
    throw new Error(`Access denied: "${inputPath}" resolves outside the workspace.`);
  }

  return realTarget;
}

// --- 2. Tool Input Schemas (Zod) & API Declarations ---

const ListFilesInputSchema = z.object({
  path: z.string().default("."),
});

const ReadFileInputSchema = z.object({
  path: z.string().min(1, "path must not be empty"),
});

const functionDeclarations: FunctionDeclaration[] = [
  {
    name: "list_files",
    description:
      "List files and subdirectories inside a directory within the current workspace.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        path: {
          type: Type.STRING,
          description:
            'Relative path to the directory to list (defaults to "." for the workspace root).',
        },
      },
    },
  },
  {
    name: "read_file",
    description: "Read the UTF-8 text contents of a file within the current workspace.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        path: {
          type: Type.STRING,
          description: "Relative path to the file to read.",
        },
      },
      required: ["path"],
    },
  },
];

// --- 3. Local Tool Execution ---

async function executeTool(
  name: string,
  rawArgs: unknown,
): Promise<Record<string, unknown>> {
  try {
    switch (name) {
      case "list_files": {
        const parsed = ListFilesInputSchema.safeParse(rawArgs ?? {});
        if (!parsed.success) {
          return { error: `Invalid arguments: ${parsed.error.message}` };
        }

        const dirPath = await resolveWorkspacePath(parsed.data.path);
        const entries = await fs.readdir(dirPath, { withFileTypes: true });
        const items = entries
          .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
          .sort();

        return { path: parsed.data.path, entries: items };
      }

      case "read_file": {
        const parsed = ReadFileInputSchema.safeParse(rawArgs ?? {});
        if (!parsed.success) {
          return { error: `Invalid arguments: ${parsed.error.message}` };
        }

        const filePath = await resolveWorkspacePath(parsed.data.path);
        const baseName = path.basename(filePath);
        if (
          baseName === ".env" ||
          (baseName.startsWith(".env.") && baseName !== ".env.example")
        ) {
          return { error: `Access denied: refusing to read secret file "${parsed.data.path}".` };
        }

        const stat = await fs.stat(filePath);
        if (!stat.isFile()) {
          return { error: `"${parsed.data.path}" is not a regular file.` };
        }

        const content = await fs.readFile(filePath, "utf-8");
        return { path: parsed.data.path, content };
      }

      default:
        return { error: `Unknown tool: "${name}"` };
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { error: message };
  }
}

// --- 4. Core Agent While-Loop ---

async function runAgent(userPrompt: string): Promise<void> {
  if (!process.env.GEMINI_API_KEY) {
    console.error("Error: GEMINI_API_KEY is not set. Add it to your .env file.");
    process.exitCode = 1;
    return;
  }

  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

  // The entire conversation state lives right here in memory.
  const contents: Content[] = [
    {
      role: "user",
      parts: [{ text: userPrompt }],
    },
  ];

  let turn = 0;

  while (turn < MAX_TURNS) {
    turn += 1;

    console.log(`\n========== TURN ${turn}: contents sent to ${MODEL} ==========`);
    console.log(JSON.stringify(contents, null, 2));

    const response = await ai.models.generateContent({
      model: MODEL,
      contents,
      config: {
        systemInstruction: SYSTEM_INSTRUCTION,
        tools: [{ functionDeclarations }],
      },
    });

    const modelContent = response.candidates?.[0]?.content;
    if (!modelContent) {
      throw new Error("Model returned no content candidate.");
    }

    // Preserve the model's exact Content turn (text, functionCall parts, signatures, etc.)
    contents.push(modelContent);

    const functionCalls = response.functionCalls ?? [];

    // Termination condition: no tool calls requested -> model gave its final answer.
    if (functionCalls.length === 0) {
      console.log(`\n========== FINAL contents (after turn ${turn}) ==========`);
      console.log(JSON.stringify(contents, null, 2));

      console.log("\n========== ASSISTANT ==========");
      console.log(response.text ?? "(empty response)");
      return;
    }

    // Execute every requested tool call and return all results in one "user" turn.
    const responseParts: Part[] = [];
    for (const call of functionCalls) {
      const toolName = call.name ?? "unknown";
      console.log(`\n[tool] ${toolName}(${JSON.stringify(call.args ?? {})})`);

      const result = await executeTool(toolName, call.args);

      responseParts.push({
        functionResponse: {
          ...(call.id ? { id: call.id } : {}),
          name: toolName,
          response: result,
        },
      });
    }

    contents.push({
      role: "user",
      parts: responseParts,
    });
  }

  console.error(`\nStopped after reaching MAX_TURNS (${MAX_TURNS}).`);
}

// --- 5. CLI Entrypoint ---

const prompt = process.argv.slice(2).join(" ").trim();
if (!prompt) {
  console.error('Usage: pnpm start "<your prompt>"');
  process.exit(1);
}

runAgent(prompt).catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
