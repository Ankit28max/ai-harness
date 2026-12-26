import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { runAgent, type AgentEvent } from "../src/agent.js";
import { parseArgs } from "../src/cli.js";
import { MockProvider } from "../src/provider.js";
import { WorkspaceGuard } from "../src/workspace.js";

let root: string;

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "harness-agent-"));
  await fs.writeFile(path.join(root, "package.json"), '{"name":"demo"}\n');
});

after(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

test("agent loop runs tools via the mock provider and finishes", async () => {
  const events: AgentEvent[] = [];
  const result = await runAgent("what is here?", {
    provider: new MockProvider(),
    toolContext: { workspace: new WorkspaceGuard(root) },
    onEvent: (event) => events.push(event),
  });
  assert.equal(result.completed, true);
  assert.match(result.text, /package\.json/);
  assert.ok(events.some((e) => e.type === "tool_call"));
  assert.ok(events.some((e) => e.type === "tool_result"));
  assert.ok(events.some((e) => e.type === "final"));
});

test("agent loop stops at max turns", async () => {
  const looping = new MockProvider(() => ({
    toolCalls: [{ name: "list_files", args: { path: "." } }],
  }));
  const result = await runAgent("loop forever", {
    provider: looping,
    toolContext: { workspace: new WorkspaceGuard(root) },
    maxTurns: 3,
  });
  assert.equal(result.completed, false);
  assert.equal(result.turns, 3);
  assert.match(result.text, /maximum of 3 turns/);
});

test("agent loop surfaces tool errors to the model and recovers", async () => {
  const script = new MockProvider((_input, turn) =>
    turn === 0
      ? { toolCalls: [{ name: "read_file", args: { path: ".env" } }] }
      : { text: "I cannot read secrets, understood.", toolCalls: [] },
  );
  const events: AgentEvent[] = [];
  const result = await runAgent("read the env", {
    provider: script,
    toolContext: { workspace: new WorkspaceGuard(root) },
    onEvent: (event) => events.push(event),
  });
  assert.equal(result.completed, true);
  const toolResult = events.find((e) => e.type === "tool_result");
  assert.ok(toolResult && toolResult.type === "tool_result");
  assert.match(String(toolResult.result["error"]), /secret/);
});

test("mock write demo goes through the approval hook", async () => {
  let approvals = 0;
  const result = await runAgent("write a demo file", {
    provider: new MockProvider(),
    toolContext: {
      workspace: new WorkspaceGuard(root),
      approveWrite: async () => {
        approvals += 1;
        return true;
      },
    },
  });
  assert.equal(result.completed, true);
  assert.equal(approvals, 1);
  assert.match(await fs.readFile(path.join(root, "mock-demo.txt"), "utf-8"), /mock provider/);
});

test("parseArgs handles flags and prompts", () => {
  const options = parseArgs(["--mock", "--max-turns", "5", "-C", "/tmp/x", "hello", "world"]);
  assert.equal(options.mock, true);
  assert.equal(options.maxTurns, 5);
  assert.equal(options.workspace, "/tmp/x");
  assert.equal(options.prompt, "hello world");

  const ui = parseArgs(["--ui", "--port=4999"]);
  assert.equal(ui.ui, true);
  assert.equal(ui.port, 4999);

  assert.throws(() => parseArgs(["--nope"]), /Unknown flag/);
  assert.throws(() => parseArgs(["--max-turns", "0"]), /positive integer/);
});
