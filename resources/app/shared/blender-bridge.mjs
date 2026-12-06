/**
 * Creator Studio <-> Blender link.
 *
 * Talks to the DSH Bridge add-on inside a running Blender over TCP
 * (127.0.0.1:9876, token handshake) and exposes the handful of operations the
 * Creator Studio assistants need:
 *
 *   blenderStatus()   is a Blender window open, what scene is in it
 *   blenderCall()     raw bridge call (studio.export, unity.export, execute, ...)
 *   blenderPublish()  export GLB (+manifest) and copy it into the open Creator
 *                     Studio project's assets folder, optionally with a Unity FBX
 *
 * Configuration (environment):
 *   DSH_BLENDER_HOST        default 127.0.0.1
 *   DSH_BLENDER_PORT        default 9876
 *   DSH_BLENDER_TOKEN_FILE  default <DSH-Toolstack>/secrets/blender-bridge-token
 *   TWIX_CS_PROJECT_DIR     override the Creator Studio project folder
 *   TWIX_DATA_DIR           Creator Studio data dir (to resolve the project)
 *   TWIX_CODING_PROJECT_ID  project id whose assets/ folder receives models
 */

import net from "node:net";
import fs from "node:fs";
import path from "node:path";

const HOST = process.env.DSH_BLENDER_HOST || "127.0.0.1";
const PORT = Number(process.env.DSH_BLENDER_PORT || 9876);
const TOKEN_FILE =
  process.env.DSH_BLENDER_TOKEN_FILE ||
  "C:\\Users\\Administrator\\Documents\\DSH-Toolstack\\secrets\\blender-bridge-token";
const CONNECT_TIMEOUT_MS = 4000;
const DEFAULT_TIMEOUT_MS = 120_000;

export function blenderConfig() {
  return { host: HOST, port: PORT, tokenFile: TOKEN_FILE };
}

export function readToken() {
  try {
    const raw = fs.readFileSync(TOKEN_FILE, "utf8").replace(/^\uFEFF/, "");
    const token = (raw.split(/\r?\n/)[0] || "").trim();
    if (token.length >= 8) return token;
  } catch {}
  return "";
}

function connectionError(detail) {
  return new Error(
    `Blender is not reachable at ${HOST}:${PORT}${detail ? ` (${detail})` : ""}.\n` +
      "Open Blender with the DSH Bridge add-on enabled (3D Viewport > N > DSH must say " +
      `"Running on ${HOST}:${PORT}"), then retry. Blender only serves requests while its window is open.`,
  );
}

/**
 * One call per connection: authenticate, send one JSON line, read one reply.
 */
export function blenderCall(method, params = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const token = readToken();
  if (!token) {
    return Promise.reject(
      new Error(`Blender bridge token missing: ${TOKEN_FILE}. Run the DSH installer or point DSH_BLENDER_TOKEN_FILE at the token file.`),
    );
  }
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: HOST, port: PORT });
    socket.setNoDelay(true);
    socket.setEncoding("utf8");
    let buffer = "";
    let authed = false;
    let settled = false;

    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      try {
        socket.destroy();
      } catch {}
      if (error) reject(error);
      else resolve(value);
    };

    const deadline = setTimeout(() => {
      finish(connectionError(`timed out after ${Math.round(timeoutMs / 1000)}s in '${method}'`));
    }, timeoutMs);

    socket.setTimeout(CONNECT_TIMEOUT_MS, () => {
      if (!authed) finish(connectionError("connection timed out"));
    });

    socket.on("connect", () => {
      socket.setTimeout(0);
      socket.write(JSON.stringify({ token }) + "\n");
    });

    socket.on("data", (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (!authed) {
          if (message.ok !== true) {
            finish(new Error(`Blender bridge rejected the handshake: ${message.error || "unknown error"}`));
            return;
          }
          authed = true;
          socket.write(JSON.stringify({ id: "1", method, params }) + "\n");
          continue;
        }
        if (message.ok) finish(null, message.result);
        else finish(new Error(String(message.error || "Blender returned an unknown error")));
        return;
      }
    });

    socket.on("error", (error) => {
      finish(connectionError(error.code || error.message));
    });
  });
}

let statusCache = { at: 0, value: null };

export async function blenderStatus(force = false) {
  const now = Date.now();
  if (!force && statusCache.value && now - statusCache.at < 2000) return statusCache.value;
  try {
    const ping = await blenderCall("ping", {}, 6000);
    let studio = null;
    try {
      studio = await blenderCall("studio.status", {}, 8000);
    } catch {
      studio = null;
    }
    const value = {
      online: true,
      host: HOST,
      port: PORT,
      blender: ping.blender,
      filepath: ping.filepath,
      scene: ping.scene,
      objects: ping.objects,
      handoffReady: Boolean(studio && studio.handoff_ready),
      studio,
    };
    statusCache = { at: now, value };
    return value;
  } catch (error) {
    const value = { online: false, host: HOST, port: PORT, error: error.message };
    statusCache = { at: now, value };
    return value;
  }
}

export function clearBlenderStatusCache() {
  statusCache = { at: 0, value: null };
}

/** Where the open Creator Studio project keeps its 3D assets. */
export function creatorStudioProjectDir() {
  if (process.env.TWIX_CS_PROJECT_DIR) return path.resolve(process.env.TWIX_CS_PROJECT_DIR);
  const dataDir = process.env.TWIX_DATA_DIR || "C:\\Users\\Administrator\\Documents\\3D Creator Studio";
  const projectId =
    process.env.TWIX_CODING_PROJECT_ID || process.env.TWIX_PROJECT_ID || "prj_globallearning";
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dataDir, "projects.json"), "utf8"));
    const list = Array.isArray(raw) ? raw : raw.projects || [];
    const project = list.find((entry) => entry && entry.id === projectId) || list[0];
    if (project && project.path) return path.resolve(project.path);
  } catch {}
  return path.resolve("E:\\CREATOR STUDIO\\Creator Studio Projects");
}

function sanitizeName(value) {
  const text = String(value || "").trim().replace(/[^A-Za-z0-9._-]+/g, "_");
  return text.replace(/^[._-]+|[._-]+$/g, "") || "BlenderAsset";
}

/**
 * Export the Blender scene/selection and publish it to Creator Studio.
 * `targets` are forwarded to the DSH Studio Link add-on (handoff, creator-studio, unity).
 */
export async function blenderPublish({
  name,
  selectionOnly = false,
  unity = false,
  copyToProject = true,
} = {}) {
  const status = await blenderStatus(true);
  if (!status.online) throw new Error(status.error || "Blender is not reachable.");
  const safeName = sanitizeName(name || path.basename(status.filepath || "") || "BlenderAsset");
  const targets = ["handoff"];
  if (status.handoffReady) targets.push("creator-studio");
  if (unity && status.handoffReady) targets.push("unity");

  let manifest;
  if (status.handoffReady) {
    manifest = await blenderCall("studio.export", { name: safeName, selectionOnly, targets }, 300000);
  } else {
    // Fallback: plain export when the DSH Studio Link add-on is missing.
    const outDir = path.join(process.env.DSH_HANDOFF_DIR || "C:\\Users\\Administrator\\Documents\\DSH-Toolstack\\data\\studio-handoff", "out");
    fs.mkdirSync(outDir, { recursive: true });
    const glb = path.join(outDir, safeName + ".glb");
    await blenderCall("export.file", { path: glb, format: "glb", selectionOnly }, 300000);
    manifest = { name: safeName, files: { handoff: glb }, totals: null, manifest: null, bounds: null };
  }

  const source = manifest.files && manifest.files.handoff;
  const published = { ...manifest, creatorStudio: null };

  if (copyToProject && source && fs.existsSync(source)) {
    const targetDir = path.join(creatorStudioProjectDir(), "assets");
    fs.mkdirSync(targetDir, { recursive: true });
    const target = path.join(targetDir, path.basename(source));
    fs.copyFileSync(source, target);
    published.creatorStudio = target;
  }
  return published;
}

export function blenderTokenPresent() {
  return Boolean(readToken());
}
