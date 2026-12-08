import express from "express";
import fs from "node:fs/promises";
import path from "node:path";

/* Creator Studio -> server laptop control.
 *
 * The bot on the server laptop exposes an admin API over the same ngrok tunnel
 * the chat cloud already uses (see admin_api.py). This module wraps it for the
 * app: status, command runner, job polling, bot restart and the ngrok log.
 * Credentials live in <dataDir>/server-control.json and can be read or changed
 * from the Unity applet's Server wing. */

const DEFAULTS = {
  baseUrl: process.env.TWIX_CLOUD_URL || "https://spearhead-versus-stimulant.ngrok-free.dev",
  username: process.env.TWIX_SERVER_USER || "admin",
  password: process.env.TWIX_SERVER_PASS || "380112",
  remoteToken: process.env.TWIX_REMOTE_TOKEN || "17f2df61784db495cf221068f4bf328c",
};

// The free ngrok host this panel was written against ran out of its monthly
// request quota, so treating it as a real address meant every admin call died
// with 403 ERR_NGROK_727. It is now only a fallback: anything else the operator
// saved in server-control.json is still honoured exactly as typed.
const LEGACY_BASE_URL = "https://spearhead-versus-stimulant.ngrok-free.dev";
const TOKEN_TTL_MS = 10 * 60_000;
const BASE_TTL_MS = 60 * 1000;

export function createServerControl({ dataDir, log = () => null, resolveBase }) {
  const configFile = path.join(dataDir, "server-control.json");
  let configCache = null;
  let tokenCache = null;
  let dynamicBase = "";
  let dynamicBaseAt = 0;

  /**
   * Address the admin API is actually dialled on. A URL the operator chose wins;
   * the legacy ngrok default is replaced by the runtime-resolved cloud endpoint
   * the app already uses for chat and licensing.
   */
  async function controlBase(config) {
    const configured = cleanUrl(config.baseUrl);
    if (configured && configured !== LEGACY_BASE_URL) return configured;
    if (typeof resolveBase === "function") {
      if (dynamicBase && Date.now() - dynamicBaseAt < BASE_TTL_MS) return dynamicBase;
      try {
        const found = cleanUrl(await resolveBase());
        if (/^https?:\/\//i.test(found)) {
          dynamicBase = found;
          dynamicBaseAt = Date.now();
          return found;
        }
      } catch {}
    }
    if (dynamicBase) return dynamicBase;
    return configured || LEGACY_BASE_URL;
  }

  const cleanUrl = (value) => String(value || "").trim().replace(/\/+$/, "");

  async function loadConfig() {
    if (configCache) return configCache;
    let stored = {};
    try {
      stored = JSON.parse(await fs.readFile(configFile, "utf8"));
    } catch {
      stored = {};
    }
    configCache = {
      baseUrl: cleanUrl(stored.baseUrl || DEFAULTS.baseUrl),
      username: String(stored.username || DEFAULTS.username),
      password: String(stored.password || DEFAULTS.password),
      remoteToken: String(stored.remoteToken ?? DEFAULTS.remoteToken),
    };
    // Write the defaults once so the file is visible and editable.
    if (!Object.keys(stored).length) {
      await fs.mkdir(path.dirname(configFile), { recursive: true }).catch(() => null);
      await fs.writeFile(configFile, JSON.stringify(configCache, null, 2), "utf8").catch(() => null);
    }
    return configCache;
  }

  async function saveConfig(patch) {
    const current = await loadConfig();
    const next = {
      ...current,
      ...(patch.baseUrl !== undefined ? { baseUrl: cleanUrl(patch.baseUrl) } : {}),
      ...(patch.username !== undefined ? { username: String(patch.username) } : {}),
      ...(patch.password !== undefined && String(patch.password) ? { password: String(patch.password) } : {}),
      ...(patch.remoteToken !== undefined ? { remoteToken: String(patch.remoteToken) } : {}),
    };
    configCache = next;
    tokenCache = null;
    await fs.mkdir(path.dirname(configFile), { recursive: true }).catch(() => null);
    await fs.writeFile(configFile, JSON.stringify(next, null, 2), "utf8");
    return next;
  }

  async function rawRequest(pathname, { method = "GET", body, timeout = 25000, token = "" } = {}) {
    const config = await loadConfig();
    const base = await controlBase(config);
    const headers = {
      "Content-Type": "application/json",
      "ngrok-skip-browser-warning": "true",
    };
    if (config.remoteToken) headers["X-Remote-Token"] = config.remoteToken;
    if (token) headers.Authorization = "Bearer " + token;
    const response = await fetch(base + pathname, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(data?.error || "Server HTTP " + response.status);
      error.status = response.status;
      throw error;
    }
    return data;
  }

  async function adminToken(force = false) {
    if (!tokenCache || force || Date.now() - tokenCache.at > TOKEN_TTL_MS) {
      const config = await loadConfig();
      const data = await rawRequest("/api/login", {
        method: "POST",
        body: { username: config.username, password: config.password },
        timeout: 20000,
      });
      if (!data?.token) throw new Error("The server refused the admin login.");
      tokenCache = { token: String(data.token), at: Date.now() };
    }
    return tokenCache.token;
  }

  async function adminFetch(pathname, options = {}) {
    const config = await loadConfig();
    // The dedicated remote token is enough; fall back to a normal admin login
    // for a server build that predates it.
    if (config.remoteToken) {
      try {
        return await rawRequest(pathname, options);
      } catch (error) {
        if (error.status !== 401 && error.status !== 403) throw error;
      }
    }
    let token = await adminToken();
    try {
      return await rawRequest(pathname, { ...options, token });
    } catch (error) {
      if (error.status !== 401 && error.status !== 403) throw error;
      token = await adminToken(true);
      return await rawRequest(pathname, { ...options, token });
    }
  }

  const router = express.Router();

  router.get("/config", async (req, res) => {
    try {
      const config = await loadConfig();
      res.json({ ok: true, config: { ...config, password: config.password ? "••••••" : "" } });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  router.post("/config", async (req, res) => {
    try {
      const body = req.body || {};
      const config = await saveConfig(body);
      res.json({ ok: true, config: { ...config, password: config.password ? "••••••" : "" } });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  router.get("/status", async (req, res) => {
    try {
      const status = await adminFetch("/api/admin/status", { timeout: 20000 });
      res.json({ ok: true, ...status, checkedAt: new Date().toISOString() });
    } catch (error) {
      res.status(502).json({ ok: false, error: error.message, checkedAt: new Date().toISOString() });
    }
  });

  router.post("/exec", async (req, res) => {
    try {
      const body = req.body || {};
      const command = String(body.command || "").trim();
      if (!command) return res.status(400).json({ error: "A command is required." });
      const timeout = Math.max(5, Math.min(300, Number(body.timeout) || 120));
      const result = await adminFetch("/api/admin/exec", {
        method: "POST",
        body: { command, cwd: body.cwd || "", timeout, detach: Boolean(body.detach) },
        timeout: (timeout + 15) * 1000,
      });
      res.json({ ok: true, ...result });
    } catch (error) {
      res.status(502).json({ ok: false, error: error.message });
    }
  });

  router.get("/jobs", async (req, res) => {
    try {
      const limit = Math.max(1, Math.min(40, Number(req.query.limit) || 20));
      const data = await adminFetch("/api/admin/jobs?limit=" + limit, { timeout: 20000 });
      res.json({ ok: true, jobs: data.jobs || [] });
    } catch (error) {
      res.status(502).json({ ok: false, error: error.message });
    }
  });

  router.post("/restart", async (req, res) => {
    try {
      const data = await adminFetch("/api/admin/restart", { method: "POST", body: {}, timeout: 20000 });
      log("info", "server-control", "bot restart requested");
      res.json({ ok: true, ...data });
    } catch (error) {
      res.status(502).json({ ok: false, error: error.message });
    }
  });

  router.get("/logs", async (req, res) => {
    try {
      const data = await adminFetch("/api/admin/logs", { timeout: 20000 });
      res.json({ ok: true, ...data });
    } catch (error) {
      res.status(502).json({ ok: false, error: error.message });
    }
  });

  return { router, loadConfig };
}
