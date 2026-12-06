#!/usr/bin/env node
/**
 * TwiX scene MCP server.
 *
 * Runs as a local stdio MCP server spawned by OpenCode. Every tool call is
 * forwarded over HTTP to the TwiX desktop bridge, which executes it against the
 * live Three.js scene in the connected workspace and returns a structured result.
 */
import { readFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { tools } from "../shared/tools.mjs";

const BRIDGE_URL = process.env.TWIX_BRIDGE_URL || "http://127.0.0.1:4317";
function bridgeToken() {
  const file = process.env.TWIX_BRIDGE_TOKEN_FILE || "";
  if (file) {
    try {
      const value = readFileSync(file, "utf8").trim();
      if (value) return value;
    } catch {}
  }
  return process.env.TWIX_BRIDGE_TOKEN || "";
}
const BRIDGE_TOKEN = bridgeToken();
const PROJECT_ID = process.env.TWIX_PROJECT_ID || "";
const RUNNER = process.env.TWIX_CODING_RUNNER || "";
const RUN_ID =
  process.env.TWIX_CODING_RUN_ID ||
  "run_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

/*
 * Mirror every scene tool call into the 3D AI panel (and any other applet that
 * lists 3d activity) so a console session is visible live. Best-effort: a
 * failure to report never blocks the tool itself.
 */
async function reportSceneActivity(entry) {
  if (!BRIDGE_URL) return;
  try {
    await fetch(`${BRIDGE_URL}/api/ai-activity`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token: bridgeToken(),
        projectId: PROJECT_ID,
        ...entry,
      }),
      signal: AbortSignal.timeout(8000),
    });
  } catch {}
}

const server = new Server(
  {
    name: "twix-scene",
    version: "0.1.0",
  },
  {
    capabilities: {
      tools: {},
    },
  },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  })),
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  const startedAt = Date.now();
  void reportSceneActivity({ panel: "3d", tool: name, status: "running", runner: RUNNER, runId: RUN_ID });
  let result;
  try {
    result = await runSceneTool(name, args || {});
  } catch (error) {
    result = {
      content: [{ type: "text", text: JSON.stringify({ ok: false, error: error.message }) }],
      isError: true,
    };
  }
  const payload = result && result.structuredContent ? result.structuredContent : null;
  const failed = Boolean(result && (result.isError || (payload && payload.ok === false)));
  void reportSceneActivity({
    panel: "3d",
    tool: name,
    runner: RUNNER,
    runId: RUN_ID,
    status: failed ? "error" : "done",
    summary:
      payload && payload.ok !== false ? String(payload.summary || payload.path || "").slice(0, 200) : "",
    error: failed ? String((payload && payload.error) || "") : "",
    ms: Date.now() - startedAt,
  });
  return result;
});

async function runSceneTool(name, args) {
  const tool = tools.find((t) => t.name === name);
  if (!tool) {
    return {
      content: [{ type: "text", text: JSON.stringify({ ok: false, error: `Unknown TwiX tool: ${name}` }) }],
      isError: true,
    };
  }
  if (!BRIDGE_TOKEN || !PROJECT_ID) {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({ ok: false, error: "TwiX bridge is not configured for this workspace." }),
        },
      ],
      isError: true,
    };
  }

  try {
    const res = await fetch(`${BRIDGE_URL}/api/bridge/tool`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token: bridgeToken(),
        projectId: PROJECT_ID,
        origin: "scene",
        name,
        args: args || {},
      }),
      signal: AbortSignal.timeout(310000),
    });
    const text = await res.text();
    let result;
    try {
      result = JSON.parse(text);
    } catch {
      result = { ok: false, error: `Bridge returned invalid JSON (HTTP ${res.status})`, raw: text.slice(0, 500) };
    }
    const image = typeof result?.image === "string" ? result.image : "";
    const textResult = image ? { ...result, image: "[image attached]" } : result;
    const payload = JSON.stringify(textResult);
    return {
      content: [
        { type: "text", text: payload },
        ...(image ? [{ type: "image", data: image, mimeType: "image/png" }] : []),
      ],
      structuredContent: textResult,
      isError: result?.ok === false,
    };
  } catch (error) {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ok: false,
            error: `TwiX bridge unreachable: ${error.message}. Is the TwiX app open on this project?`,
          }),
        },
      ],
      isError: true,
    };
  }
}

const transport = new StdioServerTransport();
await server.connect(transport);
