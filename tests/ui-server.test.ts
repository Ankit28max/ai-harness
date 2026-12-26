import assert from "node:assert/strict";
import fs from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { parseArgs } from "../src/cli.js";
import { createUiServer, type UiServerHandle } from "../src/ui-server.js";

let root: string;
let handle: UiServerHandle;
let base: string;

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "harness-ui-"));
  await fs.writeFile(path.join(root, "hello.txt"), "hello ui\n");
  await fs.writeFile(path.join(root, ".env"), "GEMINI_API_KEY=should-not-leak\n");
  handle = createUiServer(parseArgs(["--mock", "--workspace", root]));
  await new Promise<void>((resolve) => handle.server.listen(0, "127.0.0.1", resolve));
  const address = handle.server.address() as AddressInfo;
  base = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => handle.server.close(() => resolve()));
  await fs.rm(root, { recursive: true, force: true });
});

test("serves the dashboard and status without secrets", async () => {
  const html = await (await fetch(`${base}/`)).text();
  assert.match(html, /ai-harness dashboard/);
  const status = (await (await fetch(`${base}/api/status`)).json()) as Record<string, unknown>;
  assert.equal(status["provider"], "mock");
  assert.equal(status["workspace"], root);
  assert.ok(!JSON.stringify(status).includes("should-not-leak"));
});

test("file APIs hide and refuse secret files", async () => {
  const files = (await (await fetch(`${base}/api/files?path=.`)).json()) as {
    entries: string[];
  };
  assert.ok(files.entries.includes("hello.txt"));
  assert.ok(!files.entries.includes(".env"));

  const secret = await fetch(`${base}/api/file?path=.env`);
  assert.equal(secret.status, 400);
  const escape = await fetch(`${base}/api/file?path=${encodeURIComponent("../etc/passwd")}`);
  assert.equal(escape.status, 400);

  const ok = (await (await fetch(`${base}/api/file?path=hello.txt`)).json()) as {
    content: string;
  };
  assert.match(ok.content, /hello ui/);
});

test("mock chat streams events over SSE", async () => {
  const res = await fetch(`${base}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prompt: "what is here?" }),
  });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.match(text, /"type":"session"/);
  assert.match(text, /"type":"tool_call"/);
  assert.match(text, /"type":"final"/);
  assert.match(text, /hello\.txt/);
});

test("write approval flow: deny blocks, approve writes", async () => {
  async function chatAndDecide(approved: boolean): Promise<string> {
    const res = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "write a demo file" }),
    });
    assert.equal(res.status, 200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let decided = false;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      if (!decided) {
        const match = buffer.match(/"type":"approval_request","id":"([^"]+)"/);
        if (match) {
          decided = true;
          const decision = await fetch(`${base}/api/approvals/${match[1]}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ approved }),
          });
          assert.equal(decision.status, 200);
        }
      }
    }
    assert.ok(decided, "approval was requested");
    return buffer;
  }

  const denied = await chatAndDecide(false);
  assert.match(denied, /declined approval/);
  await assert.rejects(() => fs.stat(path.join(root, "mock-demo.txt")));

  const approvedRun = await chatAndDecide(true);
  assert.match(approvedRun, /write_file succeeded/);
  assert.match(await fs.readFile(path.join(root, "mock-demo.txt"), "utf-8"), /mock provider/);
});
