"use strict";

/* ai-harness dashboard — vanilla JS, no external dependencies. */

const $ = (selector) => document.querySelector(selector);
const timeline = $("#timeline");
const promptBox = $("#prompt");
const sendBtn = $("#send");

let currentSessionId = null;
let running = false;
const toolCards = new Map(); // turn+name+args key -> element (best-effort pairing)

function escapeHtml(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** Minimal, safe markdown: code blocks, inline code, bold, headings, lists, links. */
function renderMarkdown(text) {
  const blocks = String(text).split(/```/);
  let html = "";
  blocks.forEach((block, index) => {
    if (index % 2 === 1) {
      const code = block.replace(/^[a-zA-Z0-9_-]*\n/, "");
      html += `<pre><code>${escapeHtml(code)}</code></pre>`;
      return;
    }
    for (const rawLine of block.split("\n")) {
      const line = rawLine.trimEnd();
      if (!line.trim()) continue;
      let rendered = escapeHtml(line)
        .replace(/`([^`]+)`/g, "<code>$1</code>")
        .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
        .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
      const heading = line.match(/^(#{1,3})\s+(.*)$/);
      const bullet = line.match(/^[-*]\s+(.*)$/);
      if (heading) {
        const level = heading[1].length;
        rendered = escapeHtml(heading[2])
          .replace(/`([^`]+)`/g, "<code>$1</code>")
          .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
        html += `<h${level}>${rendered}</h${level}>`;
      } else if (bullet) {
        rendered = escapeHtml(bullet[1])
          .replace(/`([^`]+)`/g, "<code>$1</code>")
          .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
        html += `<ul><li>${rendered}</li></ul>`;
      } else {
        html += `<p>${rendered}</p>`;
      }
    }
  });
  return html;
}

function scrollToBottom() {
  timeline.scrollTop = timeline.scrollHeight;
}

function addUserMessage(text) {
  const el = document.createElement("div");
  el.className = "msg user";
  el.textContent = text;
  timeline.appendChild(el);
  scrollToBottom();
}

function addAssistantMessage(text) {
  const el = document.createElement("div");
  el.className = "msg assistant card";
  el.innerHTML = `<div class="role">assistant</div><div class="markdown">${renderMarkdown(text)}</div>`;
  timeline.appendChild(el);
  scrollToBottom();
}

function addMetaLine(text, isError = false) {
  const el = document.createElement("div");
  el.className = `meta-line${isError ? " error-line" : ""}`;
  el.textContent = text;
  timeline.appendChild(el);
  scrollToBottom();
}

function diffHtml(diff) {
  return String(diff)
    .split("\n")
    .map((line) => {
      const cls = line.startsWith("+ ") ? "add" : line.startsWith("- ") ? "del" : "";
      return `<span class="${cls}">${escapeHtml(line)}</span>`;
    })
    .join("\n");
}

function addToolCard(event) {
  const card = document.createElement("div");
  card.className = "tool-card card";
  const argsText = JSON.stringify(event.call.args);
  card.innerHTML = `
    <div class="tool-head" title="Click to expand">
      <span class="dot"></span>
      <span class="name">${escapeHtml(event.call.name)}</span>
      <span class="args">${escapeHtml(argsText)}</span>
    </div>
    <div class="tool-body">
      <div class="label">input</div>
      <pre>${escapeHtml(JSON.stringify(event.call.args, null, 2))}</pre>
      <div class="result-slot"></div>
    </div>`;
  card.querySelector(".tool-head").addEventListener("click", () => {
    card.classList.toggle("open");
  });
  timeline.appendChild(card);
  toolCards.set(`${event.turn}:${event.call.name}:${argsText}`, card);
  scrollToBottom();
  return card;
}

function completeToolCard(event) {
  const key = `${event.turn}:${event.call.name}:${JSON.stringify(event.call.args)}`;
  let card = toolCards.get(key);
  if (!card) card = addToolCard(event);
  const failed = typeof event.result.error === "string";
  card.classList.add(failed ? "failed" : "done");
  const slot = card.querySelector(".result-slot");
  let html = `<div class="label">${failed ? "error" : "output"}</div>`;
  if (event.result.diff) {
    html += `<pre class="diff">${diffHtml(event.result.diff)}</pre>`;
  }
  const { diff, ...rest } = event.result;
  html += `<pre>${escapeHtml(JSON.stringify(rest, null, 2))}</pre>`;
  slot.innerHTML = html;
  scrollToBottom();
}

function addApprovalCard(event) {
  const card = document.createElement("div");
  card.className = "approval card";
  const title =
    event.kind === "command" ? "Approve shell command?" : "Approve file change?";
  let detail = "";
  if (event.kind === "command") {
    detail = `<pre>${escapeHtml(event.command)}\n\ncwd: ${escapeHtml(event.cwd || ".")}</pre>`;
  } else {
    detail = `<pre class="diff">${diffHtml(event.diff || "")}</pre>`;
  }
  card.innerHTML = `
    <h3>${title}</h3>
    <div>${escapeHtml(event.summary)}</div>
    ${detail}
    <div class="actions">
      <button type="button" class="approve">Approve</button>
      <button type="button" class="deny">Deny</button>
    </div>
    <div class="verdict" hidden></div>`;
  const verdict = card.querySelector(".verdict");
  const decide = async (approved) => {
    card.querySelectorAll("button").forEach((b) => (b.disabled = true));
    try {
      const res = await fetch(`/api/approvals/${encodeURIComponent(event.id)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ approved }),
      });
      if (!res.ok) throw new Error(`approval failed (${res.status})`);
      verdict.textContent = approved ? "Approved." : "Denied.";
    } catch (err) {
      verdict.textContent = `Could not send decision: ${err.message}`;
    }
    verdict.hidden = false;
  };
  card.querySelector(".approve").addEventListener("click", () => decide(true));
  card.querySelector(".deny").addEventListener("click", () => decide(false));
  timeline.appendChild(card);
  scrollToBottom();
}

function handleEvent(event) {
  switch (event.type) {
    case "session":
      currentSessionId = event.sessionId;
      break;
    case "user_prompt":
      addUserMessage(event.text);
      break;
    case "assistant_text":
      addAssistantMessage(event.text);
      break;
    case "tool_call":
      addToolCard(event);
      break;
    case "tool_result":
      completeToolCard(event);
      break;
    case "approval_request":
      addApprovalCard(event);
      break;
    case "final":
      addAssistantMessage(event.text);
      break;
    case "max_turns":
      addMetaLine(`Stopped at max turns (${event.turns}).`);
      break;
    case "error":
      addMetaLine(`Error: ${event.message}`, true);
      break;
    case "done": {
      const usage = event.usage && event.usage.totalTokens
        ? ` · ${event.usage.totalTokens} tokens`
        : "";
      addMetaLine(`done · ${event.turns} turn(s)${usage}`);
      break;
    }
    default:
      break;
  }
}

async function sendPrompt(prompt) {
  if (running || !prompt.trim()) return;
  running = true;
  sendBtn.disabled = true;
  const welcome = timeline.querySelector(".welcome");
  if (welcome) welcome.remove();
  try {
    const res = await fetch("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt, sessionId: currentSessionId || undefined }),
    });
    if (!res.ok || !res.body) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || `request failed (${res.status})`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary;
      while ((boundary = buffer.indexOf("\n\n")) !== -1) {
        const chunk = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        for (const line of chunk.split("\n")) {
          if (line.startsWith("data: ")) {
            handleEvent(JSON.parse(line.slice(6)));
          }
        }
      }
    }
  } catch (err) {
    addMetaLine(`Error: ${err.message}`, true);
  } finally {
    running = false;
    sendBtn.disabled = false;
    promptBox.focus();
    refreshSessions();
    refreshFiles();
  }
}

/* ---------- sidebar: status, sessions, files ---------- */

async function loadStatus() {
  try {
    const status = await (await fetch("/api/status")).json();
    $("#status-line").textContent =
      `${status.provider} · ${status.model}${status.mock ? " · offline" : ""}`;
    $("#workspace-path").textContent = status.workspace;
  } catch {
    $("#status-line").textContent = "server unreachable";
  }
}

async function refreshSessions() {
  const list = $("#session-list");
  try {
    const sessions = await (await fetch("/api/sessions")).json();
    list.innerHTML = "";
    if (sessions.length === 0) {
      list.innerHTML = '<li class="session-empty">No sessions yet</li>';
      return;
    }
    for (const session of sessions.slice().reverse()) {
      const li = document.createElement("li");
      if (session.id === currentSessionId) li.className = "active";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = session.title || "(untitled)";
      btn.title = session.title || "";
      btn.addEventListener("click", () => loadSession(session.id));
      li.appendChild(btn);
      list.appendChild(li);
    }
  } catch {
    list.innerHTML = '<li class="session-empty">Could not load sessions</li>';
  }
}

async function loadSession(id) {
  if (running) return;
  const session = await (await fetch(`/api/session?id=${encodeURIComponent(id)}`)).json();
  currentSessionId = session.id;
  timeline.innerHTML = "";
  toolCards.clear();
  for (const event of session.events) {
    if (event.type === "approval_request") {
      addMetaLine(`approval requested: ${event.summary}`);
    } else {
      handleEvent(event);
    }
  }
  refreshSessions();
}

async function fetchEntries(dir) {
  const res = await fetch(`/api/files?path=${encodeURIComponent(dir)}`);
  const body = await res.json();
  if (!res.ok) throw new Error(body.error || `failed (${res.status})`);
  return body.entries || [];
}

function renderTree(entries, dir) {
  const ul = document.createElement("ul");
  for (const entry of entries) {
    const isDir = entry.endsWith("/");
    const name = isDir ? entry.slice(0, -1) : entry;
    const full = dir === "." ? name : `${dir}/${name}`;
    const li = document.createElement("li");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = isDir ? `▸ ${name}/` : name;
    if (isDir) btn.className = "dir";
    btn.addEventListener("click", async () => {
      if (!isDir) {
        openFile(full);
        return;
      }
      const existing = li.querySelector("ul");
      if (existing) {
        existing.remove();
        btn.textContent = `▸ ${name}/`;
        return;
      }
      btn.textContent = `▾ ${name}/`;
      try {
        li.appendChild(renderTree(await fetchEntries(full), full));
      } catch (err) {
        const p = document.createElement("p");
        p.className = "error";
        p.textContent = err.message;
        li.appendChild(p);
      }
    });
    li.appendChild(btn);
    ul.appendChild(li);
  }
  return ul;
}

async function refreshFiles() {
  const tree = $("#file-tree");
  try {
    tree.innerHTML = "";
    tree.appendChild(renderTree(await fetchEntries("."), "."));
  } catch (err) {
    tree.innerHTML = `<p class="error">${escapeHtml(err.message)}</p>`;
  }
}

async function openFile(filePath) {
  const viewer = $("#viewer");
  $("#viewer-path").textContent = filePath;
  $("#viewer-content").textContent = "loading…";
  viewer.hidden = false;
  try {
    const res = await fetch(`/api/file?path=${encodeURIComponent(filePath)}`);
    const body = await res.json();
    if (!res.ok) throw new Error(body.error || `failed (${res.status})`);
    $("#viewer-content").textContent =
      body.content + (body.truncated ? "\n\n[truncated]" : "");
  } catch (err) {
    $("#viewer-content").textContent = `Error: ${err.message}`;
  }
}

/* ---------- wiring ---------- */

$("#composer").addEventListener("submit", (event) => {
  event.preventDefault();
  const prompt = promptBox.value;
  promptBox.value = "";
  sendPrompt(prompt);
});

promptBox.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    $("#composer").requestSubmit();
  }
});

document.querySelectorAll(".chip").forEach((chip) => {
  chip.addEventListener("click", () => sendPrompt(chip.dataset.prompt));
});

$("#new-session").addEventListener("click", () => {
  if (running) return;
  currentSessionId = null;
  timeline.innerHTML = "";
  toolCards.clear();
  addMetaLine("New session — ask anything.");
  refreshSessions();
  promptBox.focus();
});

$("#refresh-files").addEventListener("click", refreshFiles);
$("#viewer-close").addEventListener("click", () => {
  $("#viewer").hidden = true;
});

loadStatus();
refreshSessions();
refreshFiles();
promptBox.focus();
