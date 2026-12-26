import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { isSecretBasename, WorkspaceGuard } from "../src/workspace.js";

let root: string;
let outside: string;
let guard: WorkspaceGuard;

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "harness-ws-"));
  outside = await fs.mkdtemp(path.join(os.tmpdir(), "harness-out-"));
  await fs.writeFile(path.join(root, "hello.txt"), "hello\n");
  await fs.writeFile(path.join(outside, "secret.txt"), "outside\n");
  await fs.symlink(path.join(outside, "secret.txt"), path.join(root, "escape.txt"));
  await fs.symlink(outside, path.join(root, "escape-dir"));
  guard = new WorkspaceGuard(root);
});

after(async () => {
  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(outside, { recursive: true, force: true });
});

test("resolves a normal file inside the workspace", async () => {
  const resolved = await guard.resolveExisting("hello.txt");
  assert.equal(await fs.readFile(resolved, "utf-8"), "hello\n");
});

test("rejects ../ traversal", async () => {
  await assert.rejects(() => guard.resolveExisting("../etc/passwd"), /outside the workspace/);
  await assert.rejects(
    () => guard.resolveForWrite("../../tmp/evil.txt"),
    /outside the workspace/,
  );
});

test("rejects absolute paths outside the workspace", async () => {
  await assert.rejects(
    () => guard.resolveExisting(path.join(outside, "secret.txt")),
    /outside the workspace/,
  );
});

test("rejects symlink file escape", async () => {
  await assert.rejects(() => guard.resolveExisting("escape.txt"), /outside the workspace/);
  await assert.rejects(() => guard.resolveForWrite("escape.txt"), /outside the workspace/);
});

test("rejects writes through a symlinked directory escape", async () => {
  await assert.rejects(
    () => guard.resolveForWrite("escape-dir/new.txt"),
    /outside the workspace/,
  );
});

test("allows writing a new nested file", async () => {
  const resolved = await guard.resolveForWrite("a/b/c.txt");
  assert.ok(resolved.startsWith(await fs.realpath(root)));
});

test("denies secret files for read and write, allows .env.example", async () => {
  await fs.writeFile(path.join(root, ".env"), "KEY=1\n");
  await fs.writeFile(path.join(root, ".env.example"), "KEY=\n");
  await assert.rejects(() => guard.resolveExisting(".env"), /secret file/);
  await assert.rejects(() => guard.resolveForWrite(".env"), /secret file/);
  await assert.rejects(() => guard.resolveForWrite(".env.local"), /secret file/);
  await assert.rejects(() => guard.resolveForWrite("key.pem"), /secret file/);
  const ok = await guard.resolveExisting(".env.example");
  assert.ok(ok.endsWith(".env.example"));
});

test("denies the .git directory", async () => {
  await fs.mkdir(path.join(root, ".git"), { recursive: true });
  await fs.writeFile(path.join(root, ".git", "config"), "x");
  await assert.rejects(() => guard.resolveExisting(".git/config"), /\.git/);
});

test("isSecretBasename covers env and key files", () => {
  assert.equal(isSecretBasename(".env"), true);
  assert.equal(isSecretBasename(".env.production"), true);
  assert.equal(isSecretBasename(".env.example"), false);
  assert.equal(isSecretBasename("id_rsa"), true);
  assert.equal(isSecretBasename("cert.pem"), true);
  assert.equal(isSecretBasename("index.ts"), false);
});
