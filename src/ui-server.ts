import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runAgent, type AgentEvent } from "./agent.js";
import type { CliOptions } from "./cli.js";
import { resolveConfig, type HarnessConfig } from "./config.js";
import type { HistoryItem } from "./provider.js";
import { executeTool, type ToolContext, type WriteSummary } from "./tools.js";
import { isSecretBasename, WorkspaceGuard } from "./workspace.js";

/**
 * Local web dashboard server.
 *
 * Security model:
 * - Binds 127.0.0.1 only; never exposed to the network by default.
 * - Every file API goes through the same WorkspaceGuard + tools as the CLI,
 *   so symlink escapes and secret files are refused and hidden.
 * - The API key lives only in this process; /api/status never returns it.
 * - Shell commands and file writes/edits need an explicit approve click in
 *   the UI (unless the server was started with --allow-commands, which only
 *   pre-approves commands; writes still prompt).
 */

export interface UiSession {
  id: string;
  title: string;
  createdAt: string;
  history: HistoryItem[];
  events: Array<Record<string, unknown>>;
  running: boolean;
}

interface PendingApproval {
  resolve: (approved: boolean) => void;
  timer: NodeJS.Timeout;
}

const DEFAULT_PORT = 4317;
const APPROVAL_TIMEOUT_MS = 5 * 60_000;
const MAX_BODY_BYTES = 64_000;

let idCounter = 0;
function nextId(prefix: string): string {
  idCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${idCounter}`;
}

export interface UiServerHandle {
  server: http.Server;
  config: HarnessConfig;
  sessions: Map<string, UiSession>;
  url: string;
}

export function createUiServer(options: CliOptions): UiServerHandle {
  const config = resolveConfig(options);
  const workspace = new WorkspaceGuard(config.workspaceRoot);
  const sessions = new Map<string, UiSession>();
  const pendingApprovals = new Map<string, PendingApproval>();
  const publicDir = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "public",
  );

  const status = (): Record<string, unknown> => ({
    provider: config.provider.name,
    model: config.model,
    mock: config.mock,
    workspace: config.workspaceRoot,
    maxTurns: config.maxTurns,
    allowCommands: config.allowCommands,
  });

  function sendJson(res: http.ServerResponse, code: number, body: unknown): void {
    const payload = JSON.stringify(body);
    res.writeHead(code, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(payload);
  }

  async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      const buffer = chunk as Buffer;
      size += buffer.length;
      if (size > MAX_BODY_BYTES) throw new Error("Request body too large.");
      chunks.push(buffer);
    }
    if (chunks.length === 0) return {};
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Request body must be a JSON object.");
    }
    return parsed as Record<string, unknown>;
  }

  async function handleChat(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await readJsonBody(req);
    const prompt = typeof body["prompt"] === "string" ? body["prompt"].trim() : "";
    if (!prompt) {
      sendJson(res, 400, { error: "prompt is required" });
      return;
    }
    const requestedId = typeof body["sessionId"] === "string" ? body["sessionId"] : undefined;
    let session = requestedId ? sessions.get(requestedId) : undefined;
    if (requestedId && !session) {
      sendJson(res, 404, { error: "unknown session" });
      return;
    }
    if (session?.running) {
      sendJson(res, 409, { error: "session is already running" });
      return;
    }
    if (!session) {
      session = {
        id: nextId("session"),
        title: prompt.slice(0, 80),
        createdAt: new Date().toISOString(),
        history: [],
        events: [],
        running: false,
      };
      sessions.set(session.id, session);
    }

    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
    });
    const emit = (event: Record<string, unknown>): void => {
      session.events.push(event);
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    };

    const requestApproval = (
      kind: "command" | "write",
      summary: string,
      detail: Record<string, unknown>,
    ): Promise<boolean> =>
      new Promise<boolean>((resolve) => {
        const id = nextId("approval");
        const timer = setTimeout(() => {
          pendingApprovals.delete(id);
          emit({ type: "approval_resolved", id, approved: false, reason: "timeout" });
          resolve(false);
        }, APPROVAL_TIMEOUT_MS);
        timer.unref();
        pendingApprovals.set(id, { resolve, timer });
        emit({ type: "approval_request", id, kind, summary, ...detail });
      });

    const toolContext: ToolContext = {
      workspace,
      allowCommands: config.allowCommands,
      approveCommand: (command, cwd) =>
        requestApproval("command", command, { command, cwd }),
      approveWrite: (summary: WriteSummary) =>
        requestApproval("write", `${summary.tool} ${summary.path}`, {
          tool: summary.tool,
          path: summary.path,
          diff: summary.diff,
        }),
    };

    session.running = true;
    emit({ type: "session", sessionId: session.id, title: session.title });
    emit({ type: "user_prompt", text: prompt });
    try {
      // A fresh provider per run keeps mock turn state deterministic while
      // reusing the resolved configuration.
      const runConfig = resolveConfig(options);
      const result = await runAgent(prompt, {
        provider: runConfig.provider,
        toolContext,
        maxTurns: config.maxTurns,
        history: session.history,
        verbose: config.verbose,
        onEvent: (event: AgentEvent) => emit({ ...event }),
      });
      session.history = result.history;
      emit({
        type: "done",
        completed: result.completed,
        turns: result.turns,
        usage: result.usage,
      });
    } catch (err) {
      emit({
        type: "error",
        message: err instanceof Error ? err.message : String(err),
      });
      emit({ type: "done", completed: false, turns: 0 });
    } finally {
      session.running = false;
      res.end();
    }
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const pathname = url.pathname;

        if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
          const html = await fs.readFile(path.join(publicDir, "index.html"), "utf-8");
          res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
          res.end(html);
          return;
        }
        if (req.method === "GET" && (pathname === "/app.js" || pathname === "/styles.css")) {
          const file = pathname.slice(1);
          const content = await fs.readFile(path.join(publicDir, file), "utf-8");
          res.writeHead(200, {
            "content-type": file.endsWith(".js")
              ? "text/javascript; charset=utf-8"
              : "text/css; charset=utf-8",
            "cache-control": "no-store",
          });
          res.end(content);
          return;
        }

        if (req.method === "GET" && pathname === "/api/status") {
          sendJson(res, 200, status());
          return;
        }

        if (req.method === "GET" && pathname === "/api/files") {
          const dir = url.searchParams.get("path") ?? ".";
          const result = await executeTool(
            "list_files",
            { path: dir, recursive: false, max_entries: 500 },
            { workspace },
          );
          if (Array.isArray(result["entries"])) {
            result["entries"] = (result["entries"] as string[]).filter((entry) => {
              const name = entry.replace(/\/$/, "");
              return name !== ".git" && !isSecretBasename(name);
            });
          }
          sendJson(res, result["error"] ? 400 : 200, result);
          return;
        }

        if (req.method === "GET" && pathname === "/api/file") {
          const file = url.searchParams.get("path") ?? "";
          if (!file) {
            sendJson(res, 400, { error: "path is required" });
            return;
          }
          const result = await executeTool("read_file", { path: file }, { workspace });
          sendJson(res, result["error"] ? 400 : 200, result);
          return;
        }

        if (req.method === "GET" && pathname === "/api/sessions") {
          sendJson(
            res,
            200,
            [...sessions.values()].map((s) => ({
              id: s.id,
              title: s.title,
              createdAt: s.createdAt,
              running: s.running,
              eventCount: s.events.length,
            })),
          );
          return;
        }

        if (req.method === "GET" && pathname === "/api/session") {
          const session = sessions.get(url.searchParams.get("id") ?? "");
          if (!session) {
            sendJson(res, 404, { error: "unknown session" });
            return;
          }
          sendJson(res, 200, {
            id: session.id,
            title: session.title,
            createdAt: session.createdAt,
            running: session.running,
            events: session.events,
          });
          return;
        }

        if (req.method === "POST" && pathname === "/api/chat") {
          await handleChat(req, res);
          return;
        }

        const approvalMatch = pathname.match(/^\/api\/approvals\/([^/]+)$/);
        if (req.method === "POST" && approvalMatch) {
          const id = decodeURIComponent(approvalMatch[1] ?? "");
          const pending = pendingApprovals.get(id);
          if (!pending) {
            sendJson(res, 404, { error: "unknown or expired approval" });
            return;
          }
          const body = await readJsonBody(req);
          const approved = body["approved"] === true;
          pendingApprovals.delete(id);
          clearTimeout(pending.timer);
          pending.resolve(approved);
          sendJson(res, 200, { ok: true, approved });
          return;
        }

        sendJson(res, 404, { error: "not found" });
      } catch (err) {
        if (!res.headersSent) {
          sendJson(res, 500, {
            error: err instanceof Error ? err.message : String(err),
          });
        } else {
          res.end();
        }
      }
    })();
  });

  const port = options.port ?? Number(process.env.PORT ?? DEFAULT_PORT);
  return { server, config, sessions, url: `http://127.0.0.1:${port}` };
}

/** Create and start the dashboard, printing its URL. Resolves once listening. */
export async function startUiServer(options: CliOptions): Promise<UiServerHandle> {
  const handle = createUiServer(options);
  const port = options.port ?? Number(process.env.PORT ?? DEFAULT_PORT);
  await new Promise<void>((resolve, reject) => {
    handle.server.once("error", reject);
    handle.server.listen(port, "127.0.0.1", () => resolve());
  });
  console.log(`ai-harness dashboard: ${handle.url}`);
  console.log(
    `provider=${handle.config.provider.name} model=${handle.config.model} ` +
      `workspace=${handle.config.workspaceRoot}`,
  );
  console.log("Press Ctrl+C to stop.");
  // Keep the process alive until interrupted.
  await new Promise<void>((resolve) => {
    const stop = (): void => {
      handle.server.close(() => resolve());
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  return handle;
}
