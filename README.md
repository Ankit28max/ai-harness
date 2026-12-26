# ai-harness

A small, safe coding-agent harness in TypeScript: a Gemini-powered agent loop
with sandboxed file/shell tools, usable from the CLI, an interactive REPL, or
a local web dashboard. It also ships an offline **mock provider**, so you can
try everything — including the dashboard and the approval flow — without an
API key.

## Quick start

```sh
pnpm install          # or: npm install

# Try it offline, no API key needed:
pnpm start --mock "What is in this workspace?"
pnpm ui --mock        # dashboard at http://127.0.0.1:4317

# Real model:
cp .env.example .env  # then put your GEMINI_API_KEY in .env
pnpm start "What does this project do?"
pnpm ui
```

Requires Node.js 20+.

## Usage

```sh
pnpm start "<prompt>"            # one-shot prompt, then exit
pnpm start                       # interactive REPL (terminal only)
pnpm ui                          # web dashboard (http://127.0.0.1:4317)
pnpm start --ui --port 4999      # dashboard on a custom port
pnpm start --help                # all flags
```

Useful flags:

| Flag | Meaning |
| --- | --- |
| `--mock` | Offline mock provider, no API key needed |
| `--model <name>` | Gemini model (default `gemini-2.5-flash`, or `GEMINI_MODEL`) |
| `--max-turns <n>` | Max agent turns per prompt (default 10) |
| `--workspace <dir>` / `-C <dir>` | Sandbox root for tools (default: current directory) |
| `--allow-commands` / `--yes` | Run shell commands without asking (denylist still applies) |
| `--verbose` | Dump the full conversation history every turn (debug) |
| `--ui`, `--port <n>` | Start the dashboard, optionally on a custom port |

Environment variables (see `.env.example`): `GEMINI_API_KEY` (or
`GOOGLE_API_KEY`), `GEMINI_MODEL`, `AGENT_MAX_TURNS`, `AGENT_WORKSPACE`,
`AGENT_MOCK=1`, `AGENT_ALLOW_COMMANDS=1`.

In the REPL: `/help`, `/clear` (forget history), `/exit`.

### Dashboard

`pnpm ui` serves a dark, responsive dashboard on **127.0.0.1 only**:

- Chat with live streaming of turns and tool calls (Server-Sent Events)
- Tool-call timeline with expandable inputs/outputs and diffs for edits
- Approve/deny prompts for shell commands and file writes/edits
- Workspace file browser (secrets hidden) with a file viewer
- Session history (in-memory) and provider/model/workspace status

No build step and no CDN: vanilla HTML/CSS/JS in `public/`, served by the
Node server, so it works fully offline. The API key never leaves the server
process and is never sent to the browser.

Mock-mode demo prompts: “Explore workspace”, “Write a demo file” and
“Run a command” exercise listing, write approval and command approval.

## Tools

| Tool | What it does |
| --- | --- |
| `list_files` | List a directory (optionally recursively), bounded |
| `read_file` | Read a text file, with line paging and truncation |
| `search_files` | Grep-like content search (substring or regex), bounded |
| `write_file` | Create a file; overwriting needs `overwrite: true` |
| `edit_file` | Exact-match replace; must be unique unless `replace_all` |
| `run_command` | Shell command in the workspace, with timeout and truncated output |

## Safety model

- **Workspace sandbox.** Every path must resolve inside the workspace root.
  `../` traversal, absolute paths outside the root, and symlink escapes
  (file or directory) are rejected for reads *and* writes.
- **Secrets are off-limits.** `.env`, `.env.*` (except `.env.example`),
  `*.pem`, `*.key`, SSH private keys and similar files are refused by every
  tool and hidden in the dashboard file browser. The `.git` directory is
  also denied.
- **Commands need approval.** In a terminal you are asked before each shell
  command; in non-interactive runs commands are refused unless
  `--allow-commands` is passed; in the dashboard you approve/deny in the UI.
  A denylist blocks destructive commands outright (`sudo`, `rm -rf /`,
  `mkfs`, piping downloads into a shell, force-push, …) even with approval.
  Child processes run with secret-looking environment variables stripped.
- **Bounded output everywhere.** File reads, listings, search hits and
  command output are all truncated with explicit markers, so a huge file
  cannot blow up the model context.
- **Dashboard is localhost-only** and every API route goes through the same
  workspace guard as the CLI.

This is a seatbelt, not a VM: an approved command can still do anything your
user account can. Review commands before approving them.

## Architecture

```
src/
  index.ts      entry point
  cli.ts        argument parsing, one-shot mode, REPL
  config.ts     flags + environment -> resolved config
  agent.ts      the agent loop (model turn -> tools -> results -> repeat)
  provider.ts   Provider interface, Gemini provider, offline mock provider
  tools.ts      tool definitions, zod validation, tool execution
  workspace.ts  sandbox path guard + secret-file policy
  ui-server.ts  dashboard HTTP/SSE server (127.0.0.1)
  text.ts       truncation/clamping helpers
public/         dashboard frontend (vanilla HTML/CSS/JS, no build step)
tests/          node:test suites (guard, tools, agent loop, UI server)
```

The agent loop is provider-neutral: `provider.ts` translates between the
loop's history format and Gemini's `Content` turns (preserving the model's
exact turn, including thought signatures), while the mock provider returns
deterministic scripted turns for demos and tests.

## Development

```sh
pnpm typecheck   # tsc --noEmit (strict)
pnpm test        # node:test via tsx — guard, tools, agent, UI server
pnpm build       # emit dist/ (tsconfig.build.json)
```

## Limitations

- Sessions and dashboard history are in-memory only.
- The mock provider is a demo script, not a model: it lists the workspace
  and understands “write a demo file” / “run a command” intents.
- `run_command` uses your shell; the denylist is best-effort, approval is
  the real gate.
- One workspace per process; start another instance for another project.
