import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { clampNumber, truncateText } from "./text.js";
import { isSecretBasename, WorkspaceGuard } from "./workspace.js";

/** JSON-Schema-shaped tool definition shared by all providers. */
export interface ToolDefinition {
  name: string;
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export interface ToolContext {
  workspace: WorkspaceGuard;
  /**
   * Ask a human whether a shell command may run. Return false to deny.
   * When undefined, commands are denied unless `allowCommands` is set —
   * non-interactive runs never execute commands silently.
   */
  approveCommand?: (command: string, cwd: string) => Promise<boolean>;
  /** Pre-approve shell commands (still subject to the denylist). */
  allowCommands?: boolean;
  /**
   * Ask a human whether a file write/edit may proceed (used by the web UI).
   * When undefined, writes proceed — the CLI's default. The UI always sets
   * this, so browser-driven changes need an explicit approve click.
   */
  approveWrite?: (summary: WriteSummary) => Promise<boolean>;
}

export interface WriteSummary {
  tool: "write_file" | "edit_file";
  path: string;
  /** Unified-diff-style preview, truncated. */
  diff: string;
}

export type ToolResult = Record<string, unknown>;

const LIMITS = {
  listEntries: { fallback: 200, max: 1000 },
  readChars: { fallback: 64_000, max: 256_000 },
  searchResults: { fallback: 100, max: 500 },
  searchFileBytes: 1_000_000,
  writeBytes: 1_000_000,
  commandOutputChars: 20_000,
  commandTimeoutMs: { fallback: 30_000, max: 120_000 },
} as const;

const SKIPPED_DIRS = new Set([".git", "node_modules", "dist", "coverage"]);

// ---------------------------------------------------------------------------
// Tool definitions (what the model sees)
// ---------------------------------------------------------------------------

export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: "list_files",
    description:
      "List files and subdirectories inside a directory within the workspace. " +
      "Skips .git, node_modules, dist and coverage. Results are bounded.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: 'Relative directory path (defaults to "." for the workspace root).',
        },
        recursive: {
          type: "boolean",
          description: "List recursively (default false).",
        },
        max_entries: {
          type: "number",
          description: "Maximum entries to return (default 200, max 1000).",
        },
      },
    },
  },
  {
    name: "read_file",
    description:
      "Read the UTF-8 text contents of a file within the workspace. " +
      "Large files are truncated; use start_line/end_line to page through them.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative path to the file to read." },
        start_line: { type: "number", description: "First line to return (1-based)." },
        end_line: { type: "number", description: "Last line to return (1-based, inclusive)." },
        max_chars: {
          type: "number",
          description: "Maximum characters to return (default 64000, max 256000).",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "search_files",
    description:
      "Search file contents in the workspace (grep-like). Skips .git, node_modules, " +
      "dist, coverage, binary files and secret files. Results are bounded.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Text (or regex) to search for." },
        path: {
          type: "string",
          description: 'Relative directory to search under (defaults to ".").',
        },
        regex: { type: "boolean", description: "Treat query as a regular expression." },
        case_sensitive: { type: "boolean", description: "Case-sensitive match (default false)." },
        max_results: {
          type: "number",
          description: "Maximum matches to return (default 100, max 500).",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "write_file",
    description:
      "Write UTF-8 text to a file within the workspace, creating parent directories. " +
      "Refuses to overwrite an existing file unless overwrite is true.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative path of the file to write." },
        content: { type: "string", description: "Full file content." },
        overwrite: {
          type: "boolean",
          description: "Allow replacing an existing file (default false).",
        },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "edit_file",
    description:
      "Replace an exact string in a workspace file. The old_text must occur exactly " +
      "once unless replace_all is true.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative path of the file to edit." },
        old_text: { type: "string", description: "Exact text to find." },
        new_text: { type: "string", description: "Replacement text." },
        replace_all: {
          type: "boolean",
          description: "Replace every occurrence (default false).",
        },
      },
      required: ["path", "old_text", "new_text"],
    },
  },
  {
    name: "run_command",
    description:
      "Run a shell command with the workspace as working directory. Commands need " +
      "human approval (or the --allow-commands flag), run with a timeout, have " +
      "truncated output, and destructive commands are denied outright.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command to run." },
        cwd: {
          type: "string",
          description: 'Relative working directory inside the workspace (defaults to ".").',
        },
        timeout_ms: {
          type: "number",
          description: "Timeout in milliseconds (default 30000, max 120000).",
        },
      },
      required: ["command"],
    },
  },
];

// ---------------------------------------------------------------------------
// Input schemas (what we validate before executing)
// ---------------------------------------------------------------------------

const ListFilesInput = z.object({
  path: z.string().default("."),
  recursive: z.boolean().default(false),
  max_entries: z.number().optional(),
});

const ReadFileInput = z.object({
  path: z.string().min(1, "path must not be empty"),
  start_line: z.number().int().positive().optional(),
  end_line: z.number().int().positive().optional(),
  max_chars: z.number().optional(),
});

const SearchFilesInput = z.object({
  query: z.string().min(1, "query must not be empty"),
  path: z.string().default("."),
  regex: z.boolean().default(false),
  case_sensitive: z.boolean().default(false),
  max_results: z.number().optional(),
});

const WriteFileInput = z.object({
  path: z.string().min(1, "path must not be empty"),
  content: z.string(),
  overwrite: z.boolean().default(false),
});

const EditFileInput = z.object({
  path: z.string().min(1, "path must not be empty"),
  old_text: z.string().min(1, "old_text must not be empty"),
  new_text: z.string(),
  replace_all: z.boolean().default(false),
});

const RunCommandInput = z.object({
  command: z.string().min(1, "command must not be empty"),
  cwd: z.string().default("."),
  timeout_ms: z.number().optional(),
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function walkFiles(
  dir: string,
  workspace: WorkspaceGuard,
  visit: (absolutePath: string) => Promise<boolean>,
): Promise<void> {
  // Returns early when visit() returns false (budget exhausted).
  const entries = await fs.readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIPPED_DIRS.has(entry.name)) continue;
      await walkFiles(full, workspace, visit);
    } else if (entry.isFile()) {
      if (isSecretBasename(entry.name)) continue;
      // Re-check through the guard so symlinked files can't escape.
      let resolved: string;
      try {
        resolved = await workspace.resolveExisting(
          await workspace.displayPath(full),
        );
      } catch {
        continue;
      }
      if (!(await visit(resolved))) return;
    }
  }
}

// ---------------------------------------------------------------------------
// Individual tools
// ---------------------------------------------------------------------------

async function listFiles(
  input: z.output<typeof ListFilesInput>,
  ctx: ToolContext,
): Promise<ToolResult> {
  const dirPath = await ctx.workspace.resolveExisting(input.path);
  const stat = await fs.stat(dirPath);
  if (!stat.isDirectory()) return { error: `"${input.path}" is not a directory.` };

  const maxEntries = clampNumber(
    input.max_entries,
    LIMITS.listEntries.fallback,
    1,
    LIMITS.listEntries.max,
  );
  const entries: string[] = [];
  let truncated = false;

  const collect = async (dir: string, prefix: string): Promise<void> => {
    const items = await fs.readdir(dir, { withFileTypes: true });
    items.sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      if (entries.length >= maxEntries) {
        truncated = true;
        return;
      }
      const label = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.isDirectory()) {
        entries.push(`${label}/`);
        if (input.recursive && !SKIPPED_DIRS.has(item.name)) {
          await collect(path.join(dir, item.name), label);
        }
      } else {
        entries.push(label);
      }
    }
  };

  await collect(dirPath, "");
  return { path: input.path, entries, truncated };
}

async function readFile(
  input: z.output<typeof ReadFileInput>,
  ctx: ToolContext,
): Promise<ToolResult> {
  const filePath = await ctx.workspace.resolveExisting(input.path);
  const stat = await fs.stat(filePath);
  if (!stat.isFile()) return { error: `"${input.path}" is not a regular file.` };

  const buffer = await fs.readFile(filePath);
  if (buffer.includes(0)) {
    return { error: `"${input.path}" looks like a binary file; refusing to read it as text.` };
  }
  let content = buffer.toString("utf-8");
  const totalLines = content.split("\n").length;

  if (input.start_line !== undefined || input.end_line !== undefined) {
    const lines = content.split("\n");
    const start = Math.max(1, input.start_line ?? 1);
    const end = Math.min(lines.length, input.end_line ?? lines.length);
    if (start > end) {
      return { error: `Invalid line range ${start}-${end} for a ${lines.length}-line file.` };
    }
    content = lines.slice(start - 1, end).join("\n");
  }

  const maxChars = clampNumber(
    input.max_chars,
    LIMITS.readChars.fallback,
    1,
    LIMITS.readChars.max,
  );
  const { text, truncated } = truncateText(content, maxChars);
  return { path: input.path, content: text, truncated, total_lines: totalLines };
}

async function searchFiles(
  input: z.output<typeof SearchFilesInput>,
  ctx: ToolContext,
): Promise<ToolResult> {
  const rootPath = await ctx.workspace.resolveExisting(input.path);
  const stat = await fs.stat(rootPath);
  if (!stat.isDirectory()) return { error: `"${input.path}" is not a directory.` };

  let matcher: (line: string) => boolean;
  if (input.regex) {
    let regex: RegExp;
    try {
      regex = new RegExp(input.query, input.case_sensitive ? "" : "i");
    } catch (err) {
      return { error: `Invalid regular expression: ${(err as Error).message}` };
    }
    matcher = (line) => regex.test(line);
  } else if (input.case_sensitive) {
    matcher = (line) => line.includes(input.query);
  } else {
    const needle = input.query.toLowerCase();
    matcher = (line) => line.toLowerCase().includes(needle);
  }

  const maxResults = clampNumber(
    input.max_results,
    LIMITS.searchResults.fallback,
    1,
    LIMITS.searchResults.max,
  );
  const matches: Array<{ path: string; line: number; text: string }> = [];
  let truncated = false;

  await walkFiles(rootPath, ctx.workspace, async (filePath) => {
    const fileStat = await fs.stat(filePath);
    if (fileStat.size > LIMITS.searchFileBytes) return true;
    const buffer = await fs.readFile(filePath);
    if (buffer.includes(0)) return true;
    const lines = buffer.toString("utf-8").split("\n");
    const display = await ctx.workspace.displayPath(filePath);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      if (!matcher(line)) continue;
      if (matches.length >= maxResults) {
        truncated = true;
        return false;
      }
      matches.push({
        path: display,
        line: i + 1,
        text: truncateText(line.trim(), 300).text,
      });
    }
    return true;
  });

  return { query: input.query, matches, truncated };
}

/** Small unified-diff-style preview (whole-file for writes, hunk for edits). */
function diffPreview(oldText: string, newText: string, maxLines = 60): string {
  const oldLines = oldText === "" ? [] : oldText.split("\n");
  const newLines = newText === "" ? [] : newText.split("\n");
  const lines: string[] = [];
  for (const line of oldLines.slice(0, maxLines)) lines.push(`- ${line}`);
  if (oldLines.length > maxLines) lines.push(`- … ${oldLines.length - maxLines} more lines`);
  for (const line of newLines.slice(0, maxLines)) lines.push(`+ ${line}`);
  if (newLines.length > maxLines) lines.push(`+ … ${newLines.length - maxLines} more lines`);
  return truncateText(lines.join("\n"), 8000).text;
}

async function writeFile(
  input: z.output<typeof WriteFileInput>,
  ctx: ToolContext,
): Promise<ToolResult> {
  if (Buffer.byteLength(input.content, "utf-8") > LIMITS.writeBytes) {
    return { error: `Content exceeds the ${LIMITS.writeBytes}-byte write limit.` };
  }
  const filePath = await ctx.workspace.resolveForWrite(input.path);

  let exists = false;
  try {
    const stat = await fs.stat(filePath);
    exists = true;
    if (!stat.isFile()) return { error: `"${input.path}" exists and is not a regular file.` };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (exists && !input.overwrite) {
    return {
      error: `"${input.path}" already exists. Pass overwrite: true to replace it, or use edit_file.`,
    };
  }

  const previous = exists ? await fs.readFile(filePath, "utf-8").catch(() => "") : "";
  const diff = diffPreview(previous, input.content);
  if (ctx.approveWrite) {
    const approved = await ctx.approveWrite({ tool: "write_file", path: input.path, diff });
    if (!approved) return { error: "Write not applied: the user declined approval." };
  }

  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, input.content, "utf-8");
  return {
    path: input.path,
    bytes_written: Buffer.byteLength(input.content, "utf-8"),
    created: !exists,
    diff,
  };
}

async function editFile(
  input: z.output<typeof EditFileInput>,
  ctx: ToolContext,
): Promise<ToolResult> {
  const filePath = await ctx.workspace.resolveExisting(input.path);
  const stat = await fs.stat(filePath);
  if (!stat.isFile()) return { error: `"${input.path}" is not a regular file.` };

  const original = await fs.readFile(filePath, "utf-8");
  const occurrences = original.split(input.old_text).length - 1;
  if (occurrences === 0) {
    return { error: `old_text was not found in "${input.path}". Read the file and retry.` };
  }
  if (occurrences > 1 && !input.replace_all) {
    return {
      error:
        `old_text occurs ${occurrences} times in "${input.path}". ` +
        "Add surrounding context to make it unique, or pass replace_all: true.",
    };
  }

  const updated = input.replace_all
    ? original.split(input.old_text).join(input.new_text)
    : original.replace(input.old_text, input.new_text);
  const diff = diffPreview(input.old_text, input.new_text);
  if (ctx.approveWrite) {
    const approved = await ctx.approveWrite({ tool: "edit_file", path: input.path, diff });
    if (!approved) return { error: "Edit not applied: the user declined approval." };
  }
  await fs.writeFile(filePath, updated, "utf-8");
  return {
    path: input.path,
    replacements: input.replace_all ? occurrences : 1,
    diff,
  };
}

// ---------------------------------------------------------------------------
// run_command safeguards
// ---------------------------------------------------------------------------

/**
 * Commands that are denied outright, even with approval. This is a
 * seatbelt, not a sandbox: approval (or --allow-commands) is the real gate.
 */
const DENIED_COMMAND_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /(^|[\s;&|])sudo(\s|$)/, reason: "sudo is not allowed" },
  { pattern: /(^|[\s;&|])su(\s|$)/, reason: "su is not allowed" },
  { pattern: /\b(shutdown|reboot|poweroff|halt|init\s+[06])\b/, reason: "system power commands are not allowed" },
  { pattern: /\bmkfs(\.\w+)?\b/, reason: "mkfs is not allowed" },
  { pattern: /\bdd\b[^|;&]*\bof=\/dev\//, reason: "writing to a device with dd is not allowed" },
  { pattern: />\s*\/dev\/(sd|hd|nvme|disk)/, reason: "writing to a disk device is not allowed" },
  {
    pattern: /\brm\s+(-[a-zA-Z]*[rf][a-zA-Z]*\s+)+(\/|~|\$HOME|\.\.)(\s|$)/,
    reason: "recursive deletion of /, ~ or .. is not allowed",
  },
  { pattern: /:\s*\(\s*\)\s*\{[^}]*:\s*\|\s*:/, reason: "fork bombs are not allowed" },
  { pattern: /\b(curl|wget)\b[^|;&]*\|\s*(sudo\s+)?(ba)?sh\b/, reason: "piping a download into a shell is not allowed" },
  { pattern: /\bchmod\s+(-[a-zA-Z]*R[a-zA-Z]*\s+)?777\s+\//, reason: "chmod 777 on / is not allowed" },
  { pattern: /\bgit\s+push\b[^|;&]*--force(-with-lease)?\b/, reason: "force-pushing is not allowed" },
];

export function deniedCommandReason(command: string): string | undefined {
  for (const { pattern, reason } of DENIED_COMMAND_PATTERNS) {
    if (pattern.test(command)) return reason;
  }
  return undefined;
}

/** Environment for child commands, with secret-looking variables removed. */
function commandEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)/i.test(key)) continue;
    env[key] = value;
  }
  return env;
}

async function runCommand(
  input: z.output<typeof RunCommandInput>,
  ctx: ToolContext,
): Promise<ToolResult> {
  const denied = deniedCommandReason(input.command);
  if (denied) return { error: `Command denied: ${denied}.` };

  const cwd = await ctx.workspace.resolveExisting(input.cwd);
  const stat = await fs.stat(cwd);
  if (!stat.isDirectory()) return { error: `"${input.cwd}" is not a directory.` };

  if (!ctx.allowCommands) {
    if (!ctx.approveCommand) {
      return {
        error:
          "Command not run: shell commands need human approval, and this is a " +
          "non-interactive run. Re-run in a terminal, or pass --allow-commands.",
      };
    }
    const approved = await ctx.approveCommand(input.command, cwd);
    if (!approved) return { error: "Command not run: the user declined approval." };
  }

  const timeoutMs = clampNumber(
    input.timeout_ms,
    LIMITS.commandTimeoutMs.fallback,
    100,
    LIMITS.commandTimeoutMs.max,
  );

  return await new Promise<ToolResult>((resolve) => {
    const child = spawn(input.command, {
      shell: true,
      cwd,
      env: commandEnv(),
      detached: true,
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < LIMITS.commandOutputChars * 2) stdout += chunk.toString("utf-8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < LIMITS.commandOutputChars * 2) stderr += chunk.toString("utf-8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ error: `Failed to start command: ${err.message}` });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      const out = truncateText(stdout, LIMITS.commandOutputChars);
      const errText = truncateText(stderr, LIMITS.commandOutputChars);
      resolve({
        command: input.command,
        cwd: input.cwd,
        exit_code: code,
        signal: signal ?? undefined,
        timed_out: timedOut,
        stdout: out.text,
        stderr: errText.text,
        output_truncated: out.truncated || errText.truncated,
      });
    });
  });
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

function parseInput<T>(
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
  rawArgs: unknown,
): { ok: true; value: T } | { ok: false; error: string } {
  const parsed = schema.safeParse(rawArgs ?? {});
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    return { ok: false, error: `Invalid arguments: ${issues}` };
  }
  return { ok: true, value: parsed.data };
}

/**
 * Execute one tool call. Never throws: failures come back as `{ error }`
 * so the model can see and recover from them.
 */
export async function executeTool(
  name: string,
  rawArgs: unknown,
  ctx: ToolContext,
): Promise<ToolResult> {
  try {
    switch (name) {
      case "list_files": {
        const input = parseInput(ListFilesInput, rawArgs);
        return input.ok ? await listFiles(input.value, ctx) : { error: input.error };
      }
      case "read_file": {
        const input = parseInput(ReadFileInput, rawArgs);
        return input.ok ? await readFile(input.value, ctx) : { error: input.error };
      }
      case "search_files": {
        const input = parseInput(SearchFilesInput, rawArgs);
        return input.ok ? await searchFiles(input.value, ctx) : { error: input.error };
      }
      case "write_file": {
        const input = parseInput(WriteFileInput, rawArgs);
        return input.ok ? await writeFile(input.value, ctx) : { error: input.error };
      }
      case "edit_file": {
        const input = parseInput(EditFileInput, rawArgs);
        return input.ok ? await editFile(input.value, ctx) : { error: input.error };
      }
      case "run_command": {
        const input = parseInput(RunCommandInput, rawArgs);
        return input.ok ? await runCommand(input.value, ctx) : { error: input.error };
      }
      default:
        return { error: `Unknown tool: "${name}"` };
    }
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}
