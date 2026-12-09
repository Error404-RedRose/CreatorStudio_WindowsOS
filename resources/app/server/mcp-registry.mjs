/**
 * The MCP registry: one read-only view of every MCP server the studio runs.
 *
 * Today MCP is a set of prompt pastes in the coding console, and each harness
 * keeps its own copy of the recipes, so the three drift apart. This module is
 * the single source of truth a registry panel (and later the one-click install
 * for each harness) reads from.
 *
 * Everything here is a probe with a short timeout and no side effects: an
 * unreachable server must show up as "unreachable: it is not running", never as
 * an empty menu or a thrown request.
 */

import net from "node:net";

const DEFAULT_TIMEOUT_MS = 1200;

/** The Blender add-on speaks a JSON protocol over TCP, not HTTP. */
function probeTcp(port, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    let settled = false;
    const done = (reachable, detail) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ reachable, detail });
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true, ""));
    socket.once("timeout", () => done(false, "timed out"));
    socket.once("error", (error) => done(false, String(error?.code || error?.message || error)));
  });
}

async function probeHttp(url, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) return { reachable: false, detail: "HTTP " + response.status };
    let body = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    return { reachable: true, detail: "", body };
  } catch (error) {
    return { reachable: false, detail: String(error?.name === "AbortError" ? "timed out" : error?.message || error) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Build the registry.
 *
 * `probes` are injected so the assembly can be tested without a live studio:
 *   unityPorts() -> number[]         ports answering the Unity bridge
 *   blenderPort() -> number | null   the Blender add-on port, when configured
 *   sceneToolsReady() -> boolean     the studio's own MCP server is installed
 *   studioTools() -> string[]        tools it exposes
 */
export async function buildMcpRegistry({ probes, toolLists = {} } = {}) {
  const entries = [];

  // 1. Creator Studio scene tools - the studio's own MCP server over stdio.
  const sceneReady = probes?.sceneToolsReady ? Boolean(await probes.sceneToolsReady()) : false;
  entries.push({
    id: "creator-studio",
    name: "Creator Studio scene tools",
    transport: "stdio",
    endpoint: "server/mcp-server.mjs",
    owner: "This app",
    reachable: sceneReady,
    detail: sceneReady ? "ready - token present" : "not installed: no bridge token",
    tools: toolLists.scene || [],
  });

  // 2. Unity Editor bridge - one HTTP port per running editor.
  const unityPorts = probes?.unityPorts ? await probes.unityPorts() : [];
  for (const port of unityPorts) {
    const ping = await probeHttp("http://127.0.0.1:" + port + "/ping");
    entries.push({
      id: "unity-" + port,
      name: "Unity Editor bridge",
      transport: "http:" + port,
      endpoint: "http://127.0.0.1:" + port,
      owner: "Unity package com.twilightstudio.creatorstudio",
      reachable: ping.reachable,
      detail: ping.reachable ? String(ping.body?.projectName || "editor connected") : ping.detail,
      tools: toolLists.unity || [],
    });
  }
  if (!unityPorts.length) {
    entries.push({
      id: "unity",
      name: "Unity Editor bridge",
      transport: "http",
      endpoint: "127.0.0.1:47823-47843",
      owner: "Unity package com.twilightstudio.creatorstudio",
      reachable: false,
      detail: "no editor bridge listening",
      tools: toolLists.unity || [],
    });
  }

  // 3. Blender bridge.
  const blenderPort = probes?.blenderPort ? await probes.blenderPort() : null;
  if (blenderPort) {
    const ping = await probeTcp(blenderPort);
    entries.push({
      id: "blender",
      name: "Blender bridge",
      transport: "tcp:" + blenderPort,
      endpoint: "127.0.0.1:" + blenderPort,
      owner: "DSH Bridge add-on",
      reachable: ping.reachable,
      detail: ping.reachable ? "ready - Blender is open" : "Blender is not running (" + ping.detail + ")",
      tools: toolLists.blender || [],
    });
  } else {
    entries.push({
      id: "blender",
      name: "Blender bridge",
      transport: "http",
      endpoint: "not configured",
      owner: "DSH Bridge add-on",
      reachable: false,
      detail: "no Blender bridge configured",
      tools: toolLists.blender || [],
    });
  }

  // 4. The studio's long-term memory / Overdrive layer - in-process, no socket.
  entries.push({
    id: "memory",
    name: "Memory and Overdrive",
    transport: "in-app",
    endpoint: "server memory index",
    owner: "This app",
    reachable: true,
    detail: "always available",
    tools: toolLists.memory || [],
  });

  return {
    entries,
    reachable: entries.filter((entry) => entry.reachable).length,
    total: entries.length,
    at: new Date().toISOString(),
  };
}
