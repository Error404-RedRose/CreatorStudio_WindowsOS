#!/usr/bin/env node
/**
 * Read-only exporter for a standalone OpenCode data directory.
 *
 * Creator Studio runs its own OpenCode servers, but the OpenCode desktop app /
 * CLI keeps a separate database (for example a DeepSeek harness session). That
 * database can be tens of gigabytes, so this script never copies it: it opens
 * SQLite read-only, reads only top-level sessions for one workspace and the
 * newest messages of the newest few, and prints JSON for the agent bus.
 *
 * Both storage generations are supported:
 *   - session / message / part          (Creator Studio's bundled runtime)
 *   - session_v2 / session_message      (OpenCode desktop app)
 *
 * Usage:
 *   node scripts/opencode-db-export.mjs --db <opencode.db> --workspace <dir> --limit 4
 *
 * Prints [] (exit 0) when the database, the workspace or node:sqlite is
 * unavailable. The caller treats that as "nothing to import".
 */
import fs from "node:fs";

function arg(name, fallback = "") {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0 || index + 1 >= process.argv.length) return fallback;
  return process.argv[index + 1];
}

const dbPath = arg("db");
const workspace = arg("workspace");
const limit = Math.max(1, Math.min(8, Number(arg("limit", "4")) || 4));
const maxAgeDays = Math.max(1, Math.min(90, Number(arg("maxAgeDays", "21")) || 21));

function empty() {
  console.log("[]");
  process.exit(0);
}

if (!dbPath || !fs.existsSync(dbPath)) empty();

let DatabaseSync;
try {
  ({ DatabaseSync } = await import("node:sqlite"));
} catch {
  empty();
}

const normalize = (value) => String(value || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
const rel = (value) => String(value || "").replace(/\\/g, "/").replace(/^\.\//, "");
const clean = (value, max = 1400) => String(value || "").replace(/\s+/g, " ").trim().slice(0, max);

/** A session belongs to the workspace when one path contains the other. */
function related(directory) {
  if (!directory || !workspace) return true;
  const a = normalize(directory);
  const b = normalize(workspace);
  return a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
}

function parseJson(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

let db;
try {
  db = new DatabaseSync(dbPath, { readOnly: true });
  db.exec("PRAGMA busy_timeout = 3000");
} catch {
  empty();
}

const tables = new Set(
  db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map((row) => row.name),
);

const sessionTable = tables.has("session_v2") ? "session_v2" : tables.has("session") ? "session" : "";
if (!sessionTable) empty();

function modelLabel(raw) {
  const info = parseJson(raw);
  if (info && typeof info === "object") {
    return [info.providerID || info.provider, info.id || info.modelID].filter(Boolean).join("/");
  }
  return typeof raw === "string" ? raw : "";
}

/** Newer OpenCode: session_message rows carry type + data.content. */
function messagesFromSessionMessage(sessionId) {
  const messages = [];
  const rows = db
    .prepare(
      "SELECT id, type, data, time_created FROM session_message WHERE session_id = ? ORDER BY seq DESC LIMIT 90",
    )
    .all(sessionId);
  for (const row of rows) {
    const info = parseJson(row.data) || {};
    const at = Number(info.time?.created) || Number(row.time_created) || 0;
    if (row.type === "user") {
      const text = clean(info.text, 1400);
      if (!text) continue;
      messages.push({ role: "user", text, at, tools: [] });
    } else if (row.type === "assistant") {
      const content = Array.isArray(info.content) ? info.content : [];
      const text = content
        .filter((part) => part?.type === "text")
        .map((part) => String(part.text || ""))
        .join("\n")
        .trim();
      const tools = [...new Set(content.filter((part) => part?.type === "tool").map((part) => String(part.name || part.tool || "")))].filter(Boolean);
      if (!text && !tools.length) continue;
      messages.push({
        role: "assistant",
        text: clean(text || `(used ${tools.join(", ")})`),
        at,
        tools,
      });
    }
  }
  return messages.reverse().slice(-60);
}

/** Older OpenCode: message + part tables. */
function messagesFromMessagePart(sessionId) {
  const messages = [];
  const rows = db
    .prepare(
      "SELECT id, data FROM message WHERE session_id = ? ORDER BY time_created DESC, id DESC LIMIT 90",
    )
    .all(sessionId);
  for (const row of rows) {
    const info = parseJson(row.data) || {};
    const role = info.role === "assistant" ? "assistant" : info.role === "user" ? "user" : "";
    if (!role) continue;
    const parts = db
      .prepare("SELECT data FROM part WHERE message_id = ? ORDER BY time_created ASC, id ASC LIMIT 400")
      .all(row.id)
      .map((part) => parseJson(part.data))
      .filter(Boolean);
    const text = parts
      .filter((part) => part?.type === "text" && !part.synthetic)
      .map((part) => String(part.text || ""))
      .join("\n")
      .trim();
    const tools = [...new Set(parts.filter((part) => part?.type === "tool").map((part) => String(part.tool || "")))].filter(Boolean);
    if (!text && !tools.length) continue;
    messages.push({
      role,
      text: clean(text || `(used ${tools.join(", ")})`),
      at: Number(info.time?.created) || 0,
      tools,
    });
  }
  return messages.reverse().slice(-60);
}

const output = [];
try {
  const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
  const sessions = db
    .prepare(
      `SELECT id, directory, title, model, time_created, time_updated FROM ${sessionTable} ` +
        "WHERE parent_id IS NULL ORDER BY time_updated DESC LIMIT 120",
    )
    .all();

  for (const session of sessions) {
    if (output.length >= limit) break;
    if (!session?.id) continue;
    if (Number(session.time_updated || session.time_created || 0) < cutoff) continue;
    if (!related(session.directory)) continue;

    const newer = tables.has("session_message")
      ? messagesFromSessionMessage(session.id)
      : [];
    const messages = newer.length ? newer : messagesFromMessagePart(session.id);
    if (!messages.length) continue;

    output.push({
      id: session.id,
      directory: rel(session.directory),
      title: clean(session.title || "OpenCode session", 160),
      model: modelLabel(session.model),
      createdAt: Number(session.time_created) || 0,
      updatedAt: Number(session.time_updated) || 0,
      messages,
    });
  }
} catch {
  console.log("[]");
  process.exit(0);
}

try {
  db.close();
} catch {}

console.log(JSON.stringify(output));
