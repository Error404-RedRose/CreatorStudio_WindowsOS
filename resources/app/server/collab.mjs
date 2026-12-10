import fs from "node:fs/promises";
import fssync from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import os from "node:os";
import express from "express";
import { diffManifests } from "./collab-diff.mjs";

const IGNORE_DIRS = new Set([
  ".git",
  ".vs",
  ".idea",
  "Library",
  "Temp",
  "obj",
  "Logs",
  "Build",
  "Builds",
  "UserSettings",
  "node_modules",
  "MemoryCaptures",
  "Recordings",
]);
const IGNORE_FILES = /(\.csproj|\.sln|\.user|\.pidb|\.booproj|\.svd|\.pdb|\.mdb|\.opendb|\.VC\.db|\.DS_Store)$/i;
const COLLAB_PORT = Number(process.env.TWIX_COLLAB_PORT || 47850);

function hashBuffer(buffer) {
  return crypto.createHash("sha1").update(buffer).digest("hex");
}

function safeRelative(value) {
  const raw = String(value || "").replace(/\\/g, "/").replace(/^\/+/, "");
  const parts = [];
  for (const part of raw.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") throw new Error("Path escapes the project.");
    parts.push(part);
  }
  return parts.join("/");
}

function ignored(relative) {
  const parts = relative.split("/");
  if (parts.some((part) => IGNORE_DIRS.has(part))) return true;
  return IGNORE_FILES.test(parts[parts.length - 1] || "");
}

async function scanProject(root, { hash = true, maxFiles = 60000 } = {}) {
  const base = path.resolve(root);
  const files = {};
  let totalBytes = 0;
  let count = 0;
  const walk = async (dir, prefix) => {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (count >= maxFiles) return;
      const relative = prefix ? prefix + "/" + entry.name : entry.name;
      if (ignored(relative)) continue;
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(absolute, relative);
      } else if (entry.isFile()) {
        const stat = await fs.stat(absolute).catch(() => null);
        if (!stat) continue;
        let sha1 = "";
        if (hash && stat.size <= 64 * 1024 * 1024) {
          const buffer = await fs.readFile(absolute).catch(() => null);
          if (buffer) sha1 = hashBuffer(buffer);
        }
        files[relative] = { size: stat.size, mtime: stat.mtimeMs, sha1 };
        totalBytes += stat.size;
        count += 1;
      }
    }
  };
  await walk(base, "");
  return { root: base, generatedAt: new Date().toISOString(), files, totalBytes, count };
}



export function createCollabService({ dataDir, appRoot, log = () => null, sceneDeltas = null }) {
  const collabDir = path.join(dataDir, "collab");
  const roomsFile = path.join(collabDir, "rooms.json");
  const snapshotsDir = path.join(collabDir, "checkpoints");
  let cache = null;

  const ensure = async () => {
    await fs.mkdir(collabDir, { recursive: true });
    await fs.mkdir(snapshotsDir, { recursive: true });
  };

  const load = async () => {
    if (cache) return cache;
    await ensure();
    try {
      const parsed = JSON.parse(await fs.readFile(roomsFile, "utf8"));
      cache = { rooms: Array.isArray(parsed.rooms) ? parsed.rooms : [] };
    } catch {
      cache = { rooms: [] };
    }
    for (const room of cache.rooms) startRoomWatcher(room);
    return cache;
  };

  const save = async () => {
    if (!cache) return;
    await ensure();
    const tmp = roomsFile + ".tmp";
    await fs.writeFile(roomsFile + ".tmp", JSON.stringify(cache, null, 2), "utf8");
    await fs.rename(tmp, roomsFile);
  };

  const publicRoom = (room) => ({
    id: room.id,
    name: room.name,
    host: room.host,
    hostUrl: room.hostUrl || "",
    openHouse: !!room.openHouse,
    // A locked room's token is its password, so it never leaves the host.
    // Members only learn that the room is locked and have to ask for it.
    ...(room.locked ? {} : { token: room.token }),
    locked: Boolean(room.locked),
    root: room.root,
    version: room.version,
    createdAt: room.createdAt,
    updatedAt: room.updatedAt,
    members: room.members || [],
    requests: (room.requests || []).map((item) => ({ username: item.username, at: item.at, projectName: item.projectName || "" })),
    checkpoints: (room.checkpoints || []).map((cp) => ({ id: cp.id, label: cp.label, at: cp.at, username: cp.username, files: cp.files, bytes: cp.bytes })),
    notebook: room.notebook || { text: "", updatedAt: null, author: "" },
    logs: (room.logs || []).slice(-200),
    events: (room.events || []).slice(-40),
    manifest: {
      generatedAt: room.manifest?.generatedAt,
      count: room.manifest?.count || 0,
      totalBytes: room.manifest?.totalBytes || 0,
    },
  });

  const getRoom = async (id) => {
    const store = await load();
    return store.rooms.find((room) => room.id === id) || null;
  };

  /* A wrong password is a client mistake, not a host failure, so it carries a
   * status the routes can forward: the joiner needs to tell "wrong password"
   * apart from "the host machine is offline". */
  const lockedError = () => {
    const error = new Error("Wrong password for this session.");
    error.status = 403;
    error.code = "wrong-password";
    return error;
  };

  const requireRoom = async (id, token) => {
    const room = await getRoom(id);
    if (!room) throw new Error("Collaboration room not found.");
    if (room.locked) {
      // Locked rooms have no free pass: an empty code is as wrong as a bad one.
      const supplied = String(token ?? "");
      if (!supplied || supplied !== room.token) throw lockedError();
      return room;
    }
    // Unlocked rooms keep the historical behaviour, empty code included, so
    // existing invite links and invite-code flows keep working.
    if (token && room.token !== token) throw new Error("The invite code is not valid for this room.");
    return room;
  };

  const addEvent = (room, text, severity = "info") => {
    room.events = [...(room.events || []), { at: new Date().toISOString(), text, severity }].slice(-80);
  };

  /* Realtime file sync: watch the host project and refresh the room manifest as
   * soon as Unity saves an asset, script or scene. Members poll the room state
   * every few seconds and pull the new version automatically. */
  const roomWatchers = new Map();
  const roomWatchTimers = new Map();
  const roomRefreshing = new Set();

  function stopRoomWatcher(roomId) {
    const watcher = roomWatchers.get(roomId);
    if (watcher) {
      try {
        watcher.close();
      } catch {}
    }
    roomWatchers.delete(roomId);
    const timer = roomWatchTimers.get(roomId);
    if (timer) clearTimeout(timer);
    roomWatchTimers.delete(roomId);
  }

  function startRoomWatcher(room) {
    if (!room?.id || roomWatchers.has(room.id)) return;
    if (!fssync.existsSync(room.root)) return;
    const schedule = (filename) => {
      if (filename && ignored(String(filename).replace(/\\/g, "/"))) return;
      const previous = roomWatchTimers.get(room.id);
      if (previous) clearTimeout(previous);
      roomWatchTimers.set(
        room.id,
        setTimeout(async () => {
          roomWatchTimers.delete(room.id);
          if (roomRefreshing.has(room.id)) return;
          roomRefreshing.add(room.id);
          try {
            await refreshRoom(room.id, room.token);
          } catch (error) {
            log("warning", "collab", "live refresh failed", { id: room.id, message: error.message });
          } finally {
            roomRefreshing.delete(room.id);
          }
        }, 1200),
      );
    };
    try {
      const watcher = fssync.watch(room.root, { recursive: true }, (_event, filename) => {
        schedule(filename);
      });
      watcher.on("error", () => stopRoomWatcher(room.id));
      roomWatchers.set(room.id, watcher);
    } catch {
      // Some filesystems cannot watch recursively. Fall back to a light poll.
      const timer = setInterval(() => schedule(""), 12000);
      roomWatchers.set(room.id, { close: () => clearInterval(timer) });
    }
  }

  async function ensureBridgePackage(root) {
    const source = path.join(appRoot, "unity", "com.twilightstudio.creatorstudio");
    if (!fssync.existsSync(source)) return;
    const target = path.join(root, "Packages", "com.twilightstudio.creatorstudio");
    const readVersion = async (folder) => {
      try {
        return String(JSON.parse(await fs.readFile(path.join(folder, "package.json"), "utf8")).version || "");
      } catch {
        return "";
      }
    };
    const sourceVersion = await readVersion(source);
    const targetVersion = fssync.existsSync(target) ? await readVersion(target) : "";
    if (!fssync.existsSync(target) || (sourceVersion && sourceVersion !== targetVersion)) {
      await fs.cp(source, target, { recursive: true, force: true }).catch(() => null);
    }
    const manifestPath = path.join(root, "Packages", "manifest.json");
    let manifest = {};
    try {
      manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
    } catch {
      manifest = {};
    }
    manifest.dependencies = manifest.dependencies || {};
    const desired = "file:com.twilightstudio.creatorstudio";
    if (manifest.dependencies["com.twilightstudio.creatorstudio"] === desired) return;
    manifest.dependencies["com.twilightstudio.creatorstudio"] = desired;
    await fs.mkdir(path.dirname(manifestPath), { recursive: true });
    await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
  }

  async function attachBridge(root, room) {
    await ensureBridgePackage(root);
    await fs.writeFile(
      path.join(root, "CreatorStudioCollab.json"),
      JSON.stringify(
        {
          schema: 1,
          app: "Creator Studio",
          roomId: room.id,
          roomName: room.name,
          host: room.host,
          bridgePackage: "com.twilightstudio.creatorstudio",
          bridgeVersion: "0.3.0",
          note: "Open Unity once so the bridge package registers. The host shares project files over the LAN collaboration port.",
          createdAt: new Date().toISOString(),
        },
        null,
        2,
      ),
      "utf8",
    );
  }

  async function createRoom({ root, name, host, hostUrl, openHouse = false, password = "" }) {
    if (!root) throw new Error("A Unity project folder is required.");
    const now = new Date().toISOString();
    // A chosen password becomes the room token, so the host signs its own
    // session calls with the same secret a member types to get in.
    const passphrase = String(password || "").trim();
    const room = {
      id: "room_" + Date.now().toString(36) + "_" + crypto.randomBytes(3).toString("hex"),
      token: passphrase || crypto.randomBytes(9).toString("base64url"),
      name: String(name || path.basename(root) || "Unity project").slice(0, 80),
      host: String(host || "Host"),
      hostUrl: String(hostUrl || ""),
      openHouse: !!openHouse,
      locked: Boolean(passphrase),
      passwordHint: "",
      root: path.resolve(root),
      createdAt: now,
      updatedAt: now,
      version: 1,
      manifest: null,
      members: [{ username: String(host || "Host"), role: "host", status: "ready", progress: 100, projectName: path.basename(root), lastSeen: now }],
      checkpoints: [],
      notebook: { text: "", updatedAt: now, author: String(host || "Host") },
      logs: [],
      events: [{ at: now, text: "Room created for " + path.basename(root), severity: "success" }],
    };
    await attachBridge(room.root, room);
    room.manifest = await scanProject(room.root);
    const store = await load();
    store.rooms.unshift(room);
    await save();
    startRoomWatcher(room);
    log("info", "collab", "room created", { id: room.id, root: room.root, files: room.manifest.count });
    return room;
  }

  async function refreshRoom(id, token) {
    const room = await requireRoom(id, token);
    await ensureBridgePackage(room.root).catch(() => null);
    const scan = await scanProject(room.root);
    const previous = room.manifest;
    const diff = previous ? diffManifests(scan, previous) : { different: 0 };
    room.manifest = scan;
    room.updatedAt = new Date().toISOString();
    if (diff.different) {
      room.version += 1;
      addEvent(room, "Host refreshed: " + diff.different + " file(s) changed.", "info");
    }
    await save();
    return { room: publicRoom(room), diff };
  }

  /* A closed session parks newcomers in `requests` until the host approves.
   * Open-house sessions admit immediately. The host applet watches this list,
   * plays the join chime and can accept or deny from the member wing. */
  async function joinRoom({ id, token, username, projectName = "" }) {
    // requireRoom rejects a locked room with the wrong password here, before
    // anything is queued in `requests`, so a bad code never rings the bell.
    const room = await requireRoom(id, token);
    const name = String(username || "Member").slice(0, 40);
    const now = new Date().toISOString();
    const member = (room.members || []).find((item) => item.username === name);
    let dirty = false;
    if (member) {
      // A live-sync poll re-runs this every few seconds, so never reset the
      // status or progress of somebody who is already synced.
      member.lastSeen = now;
      if (projectName && member.projectName !== String(projectName).slice(0, 120)) {
        member.projectName = String(projectName).slice(0, 120);
      }
      room.requests = (room.requests || []).filter((item) => item.username !== name);
      dirty = true;
    } else if (!room.openHouse) {
      if ((room.denied || {})[name]) {
        // A denial must stick until the host changes their mind; otherwise the
        // joiner's approval poll would re-add the same request every few seconds.
        throw new Error("The host declined this join request.");
      }
      const pending = (room.requests || []).find((item) => item.username === name);
      if (pending) {
        pending.at = now;
        pending.projectName = String(projectName || "", ).slice(0, 120);
      } else {
        room.requests = [
          ...(room.requests || []),
          { username: name, at: now, projectName: String(projectName || "").slice(0, 120) },
        ];
        addEvent(room, name + " is asking to join. Waiting for the host.", "warning");
      }
      room.updatedAt = now;
      await save();
      return { room: publicRoom(room), manifest: room.manifest, pending: true };
    } else {
      room.members = [...(room.members || []), { username: name, role: "streamer", status: "downloading", progress: 0, projectName: String(projectName || "").slice(0, 120), lastSeen: now }];
      addEvent(room, name + " joined the room.", "success");
      dirty = true;
    }
    if (dirty) {
      room.updatedAt = now;
      await save();
    }
    return { room: publicRoom(room), manifest: room.manifest, pending: false };
  }

  async function approveMember({ id, token, username }) {
    const room = await requireRoom(id, token);
    const name = String(username || "").trim();
    if (!name) throw new Error("Choose the member to admit.");
    const now = new Date().toISOString();
    room.requests = (room.requests || []).filter((item) => item.username !== name);
    if (room.denied) delete room.denied[name];
    if (!(room.members || []).some((item) => item.username === name)) {
      room.members = [
        ...(room.members || []),
        { username: name, role: "streamer", status: "downloading", progress: 0, lastSeen: now },
      ];
    }
    addEvent(room, name + " was admitted by the host.", "success");
    room.updatedAt = now;
    await save();
    return publicRoom(room);
  }

  async function denyMember({ id, token, username }) {
    const room = await requireRoom(id, token);
    const name = String(username || "").trim();
    room.requests = (room.requests || []).filter((item) => item.username !== name);
    room.denied = { ...(room.denied || {}), [name]: new Date().toISOString() };
    addEvent(room, name + " was denied by the host.", "warning");
    room.updatedAt = new Date().toISOString();
    await save();
    return publicRoom(room);
  }

  async function setMember({ id, token, username, status, progress, projectName, camera }) {
    const room = await requireRoom(id, token);
    const name = String(username || "Member");
    const member = (room.members || []).find((item) => item.username === name);
    if (!member) throw new Error("Member is not in this room.");
    if (status) member.status = String(status);
    if (progress !== undefined) member.progress = Math.max(0, Math.min(100, Number(progress) || 0));
    if (projectName !== undefined) member.projectName = String(projectName).slice(0, 120);
    if (camera && typeof camera === "object") {
      member.camera = {
        x: Number(camera.x) || 0,
        y: Number(camera.y) || 0,
        z: Number(camera.z) || 0,
      };
    }
    member.lastSeen = new Date().toISOString();
    room.updatedAt = member.lastSeen;
    /* Camera-only presence updates arrive every couple of seconds; keep them in
     * memory but do not rewrite rooms.json (which carries the whole manifest). */
    const presenceOnly = camera && status === undefined && progress === undefined && projectName === undefined;
    if (!presenceOnly) await save();
    return publicRoom(room);
  }

  /* Shared notepad: one synced document per session. Saves are last-write-wins
   * and every save is stamped with the author so the app can show who typed. */
  async function saveNotebook({ id, token, text, author }) {
    const room = await requireRoom(id, token);
    if (!room.notebook) room.notebook = { text: "", updatedAt: null, author: "" };
    const value = String(text ?? "").slice(0, 200000);
    if ((room.notebook?.text || "") === value) return room.notebook;
    room.notebook = { text: value, updatedAt: new Date().toISOString(), author: String(author || room.host) };
    room.updatedAt = room.notebook.updatedAt;
    await save();
    return room.notebook;
  }

  /* Unity console sync: every member forwards the log lines their editor just
   * produced. Lines are de-duplicated by level + message so re-polling the same
   * compile messages does not flood the session. */
  async function pushConsole({ id, token, entries, author }) {
    const room = await requireRoom(id, token);
    const incoming = Array.isArray(entries) ? entries.slice(0, 60) : [];
    const seen = new Set((room.logs || []).map((entry) => entry.hash));
    const name = String(author || room.host).slice(0, 40);
    let added = 0;
    for (const item of incoming) {
      const message = String(item?.message ?? "").replace(/\s+$/, "").slice(0, 4000);
      if (!message) continue;
      const level = String(item?.level || "info").toLowerCase();
      const hash = crypto.createHash("sha1").update(level + "|" + message).digest("hex").slice(0, 16);
      if (seen.has(hash)) continue;
      seen.add(hash);
      room.logs = [
        ...(room.logs || []),
        {
          hash,
          at: item?.at || new Date().toISOString(),
          level,
          message,
          author: name,
        },
      ].slice(-400);
      added += 1;
    }
    if (added) {
      room.updatedAt = new Date().toISOString();
      await save();
    }
    return { added, logs: (room.logs || []).slice(-200) };
  }

  async function clearConsole({ id, token }) {
    const room = await requireRoom(id, token);
    room.logs = [];
    await save();
    return { ok: true };
  }

  async function createCheckpoint({ id, token, label, username }) {
    const room = await requireRoom(id, token);
    const scan = room.manifest || (await scanProject(room.root));
    const cpId = "cp_" + Date.now().toString(36) + "_" + crypto.randomBytes(2).toString("hex");
    const target = path.join(snapshotsDir, room.id, cpId);
    await fs.mkdir(target, { recursive: true });
    let copied = 0;
    for (const relative of Object.keys(scan.files || {})) {
      const source = path.join(room.root, relative.split("/").join(path.sep));
      const dest = path.join(target, relative.split("/").join(path.sep));
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.copyFile(source, dest).catch(() => null);
      copied += 1;
    }
    const checkpoint = {
      id: cpId,
      label: String(label || "Checkpoint").slice(0, 80),
      at: new Date().toISOString(),
      username: String(username || room.host),
      manifest: scan,
      path: target,
      files: copied,
      bytes: scan.totalBytes,
    };
    room.checkpoints = [checkpoint, ...(room.checkpoints || [])].slice(0, 40);
    addEvent(room, "Checkpoint created: " + checkpoint.label, "success");
    await save();
    return { room: publicRoom(room), checkpoint };
  }

  async function rollbackRoom({ id, token, checkpointId, username }) {
    const room = await requireRoom(id, token);
    const checkpoint = (room.checkpoints || []).find((item) => item.id === checkpointId);
    if (!checkpoint) throw new Error("Checkpoint not found.");
    const current = room.manifest || (await scanProject(room.root));
    for (const relative of Object.keys(checkpoint.manifest.files || {})) {
      const source = path.join(checkpoint.path, relative.split("/").join(path.sep));
      const dest = path.join(room.root, relative.split("/").join(path.sep));
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.copyFile(source, dest).catch(() => null);
    }
    for (const relative of Object.keys(current.files || {})) {
      if (!checkpoint.manifest.files?.[relative]) {
        await fs.rm(path.join(room.root, relative.split("/").join(path.sep)), { force: true }).catch(() => null);
      }
    }
    room.manifest = await scanProject(room.root);
    room.version += 1;
    room.updatedAt = new Date().toISOString();
    addEvent(room, "Rolled back to " + checkpoint.label + " by " + String(username || room.host), "warning");
    await save();
    return publicRoom(room);
  }

  async function transferHost({ id, token, newHost }) {
    const room = await requireRoom(id, token);
    const name = String(newHost || "").trim();
    if (!name) throw new Error("Choose a member to host.");
    const previous = room.host;
    room.host = name;
    room.members = (room.members || []).map((member) =>
      member.username === name ? { ...member, role: "host", status: "ready", progress: 100 } : { ...member, role: "streamer" },
    );
    addEvent(room, "Host moved from " + previous + " to " + name + ".", "warning");
    room.updatedAt = new Date().toISOString();
    await save();
    return publicRoom(room);
  }

  async function removeMember({ id, token, username }) {
    const room = await requireRoom(id, token);
    room.members = (room.members || []).filter((member) => member.username !== username);
    addEvent(room, String(username) + " left the room.", "info");
    await save();
    return publicRoom(room);
  }

  async function removeRoom({ id, token }) {
    const room = await requireRoom(id, token);
    const store = await load();
    store.rooms = store.rooms.filter((item) => item.id !== id);
    stopRoomWatcher(id);
    await fs.rm(path.join(snapshotsDir, id), { recursive: true, force: true }).catch(() => null);
    await save();
    log("info", "collab", "room deleted", { id });
    return { ok: true };
  }

  async function localDiff({ root, manifest }) {
    const local = await scanProject(root);
    return { manifest: local, diff: diffManifests(local, manifest || { files: {} }) };
  }

  async function pullFromRemote({ remoteUrl, roomId, token, root, onProgress = () => null }) {
    const base = String(remoteUrl || "").replace(/\/+$/, "");
    if (!base) throw new Error("The host address is required.");
    const stateResponse = await fetch(base + "/state?roomId=" + encodeURIComponent(roomId) + "&token=" + encodeURIComponent(token), {
      signal: AbortSignal.timeout(15000),
    });
    if (!stateResponse.ok) throw new Error("Could not reach the host room (HTTP " + stateResponse.status + ").");
    const state = await stateResponse.json();
    const manifest = state.room?.manifestFull || state.manifest;
    const local = await scanProject(root);
    const diff = diffManifests(local, manifest);
    const targets = [...diff.changed, ...diff.added];
    let done = 0;
    for (const relative of targets) {
      const response = await fetch(
        base + "/file?roomId=" + encodeURIComponent(roomId) + "&token=" + encodeURIComponent(token) + "&path=" + encodeURIComponent(relative),
        { signal: AbortSignal.timeout(60000) },
      );
      if (!response.ok) throw new Error("Could not download " + relative + " (HTTP " + response.status + ").");
      const buffer = Buffer.from(await response.arrayBuffer());
      const target = path.join(path.resolve(root), relative.split("/").join(path.sep));
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, buffer);
      done += 1;
      onProgress(Math.round((done / Math.max(1, targets.length)) * 100), done, targets.length);
    }
    return { downloaded: done, total: targets.length, diff };
  }

  async function pushToRemote({ remoteUrl, roomId, token, root, onProgress = () => null }) {
    const base = String(remoteUrl || "").replace(/\/+$/, "");
    if (!base) throw new Error("The host address is required.");
    const stateResponse = await fetch(base + "/state?roomId=" + encodeURIComponent(roomId) + "&token=" + encodeURIComponent(token), {
      signal: AbortSignal.timeout(15000),
    });
    if (!stateResponse.ok) throw new Error("Could not reach the host room (HTTP " + stateResponse.status + ").");
    const state = await stateResponse.json();
    const manifest = state.room?.manifestFull || state.manifest;
    const local = await scanProject(root);
    const diff = diffManifests(local, manifest);
    // diffManifests is written from the downloader's point of view: "added"
    // means the host holds a file this machine does not. Uploading is the
    // mirror image, so what this machine actually sends is what only it has
    // ("deleted" in that naming) plus files both have with different bytes.
    // Using "added" made every push die reading a file that was never local,
    // which is why a member's changes never reached the host.
    const targets = [...diff.changed, ...diff.deleted].filter((relative) =>
      fssync.existsSync(path.join(path.resolve(root), relative.split("/").join(path.sep))),
    );
    let done = 0;
    for (const relative of targets) {
      const buffer = await fs.readFile(path.join(path.resolve(root), relative.split("/").join(path.sep)));
      const response = await fetch(base + "/file", {
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
          "x-room-id": roomId,
          "x-collab-token": token,
          "x-project-path": encodeURIComponent(relative),
        },
        body: buffer,
        signal: AbortSignal.timeout(60000),
      });
      if (!response.ok) throw new Error("Could not upload " + relative + " (HTTP " + response.status + ").");
      done += 1;
      onProgress(Math.round((done / Math.max(1, targets.length)) * 100), done, targets.length);
    }
    return { uploaded: done, total: targets.length, diff };
  }

  /* Remote-facing router: this is the only router exposed on the LAN port. */
  const remoteRouter = express.Router();

  const tokenOf = (req) => String(req.query.token || req.headers["x-collab-token"] || req.body?.token || "");

  /* Pass a locked-room rejection through with its own status (403) instead of
   * flattening every failure into the route's default code. */
  const failWith = (res, error, fallback) =>
    res.status(Number(error?.status) || fallback).json({ error: error.message });

  remoteRouter.get("/ping", (req, res) => res.json({ ok: true, app: "Creator Studio Collab", port: COLLAB_PORT }));

  remoteRouter.get("/state", async (req, res) => {
    try {
      const room = await requireRoom(String(req.query.roomId || ""), tokenOf(req));
      res.json({ ok: true, room: { ...publicRoom(room), manifestFull: room.manifest } });
    } catch (error) {
      failWith(res, error, 404);
    }
  });

  remoteRouter.get("/file", async (req, res) => {
    try {
      const room = await requireRoom(String(req.query.roomId || ""), tokenOf(req));
      const relative = safeRelative(String(req.query.path || ""));
      const target = path.join(room.root, relative.split("/").join(path.sep));
      if (!fssync.existsSync(target)) return res.status(404).json({ error: "File not found" });
      res.sendFile(target, { dotfiles: "allow" });
    } catch (error) {
      failWith(res, error, 400);
    }
  });

  remoteRouter.post("/file", express.raw({ type: "*/*", limit: "900mb" }), async (req, res) => {
    try {
      const room = await requireRoom(String(req.headers["x-room-id"] || req.query.roomId || ""), String(req.headers["x-collab-token"] || req.query.token || ""));
      const relative = safeRelative(decodeURIComponent(String(req.headers["x-project-path"] || req.query.path || "")));
      if (!req.body?.length) throw new Error("The uploaded file is empty.");
      const target = path.join(room.root, relative.split("/").join(path.sep));
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, req.body);
      const scan = await scanProject(room.root);
      room.manifest = scan;
      room.version += 1;
      room.updatedAt = new Date().toISOString();
      const member = (room.members || []).find((item) => item.role !== "host");
      addEvent(room, (member?.username || "A streamer") + " pushed " + relative + ".", "info");
      await save();
      res.json({ ok: true, version: room.version, bytes: req.body.length });
    } catch (error) {
      failWith(res, error, 400);
    }
  });

  remoteRouter.post("/join", async (req, res) => {
    try {
      const body = req.body || {};
      const result = await joinRoom({
        id: String(body.roomId || ""),
        token: String(body.token || ""),
        username: body.username,
        projectName: body.projectName,
      });
      res.json({ ok: true, ...result });
    } catch (error) {
      failWith(res, error, 400);
    }
  });

  remoteRouter.post("/member", async (req, res) => {
    try {
      const body = req.body || {};
      const room = await setMember({
        id: String(body.roomId || ""),
        token: String(body.token || ""),
        username: body.username,
        status: body.status,
        progress: body.progress,
        projectName: body.projectName,
        camera: body.camera,
      });
      res.json({ ok: true, room });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  remoteRouter.post("/notebook", async (req, res) => {
    try {
      const body = req.body || {};
      const notebook = await saveNotebook({
        id: String(body.roomId || ""),
        token: String(body.token || ""),
        text: body.text,
        author: body.author || body.username,
      });
      res.json({ ok: true, notebook });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  remoteRouter.post("/console", async (req, res) => {
    try {
      const body = req.body || {};
      const result = await pushConsole({
        id: String(body.roomId || ""),
        token: String(body.token || ""),
        entries: body.entries,
        author: body.author || body.username,
      });
      res.json({ ok: true, ...result });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  remoteRouter.get("/scene-delta", async (req, res) => {
    try {
      const room = await requireRoom(String(req.query.roomId || ""), tokenOf(req));
      if (!sceneDeltas) return res.json({ ok: true, roomId: room.id, version: 0, objects: [] });
      const since = Math.max(0, Number(req.query.since || 0));
      const payload = sceneDeltas(room.id, since);
      res.json({ ok: true, roomId: room.id, ...payload });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  remoteRouter.get("/console", async (req, res) => {
    try {
      const room = await requireRoom(String(req.query.roomId || ""), tokenOf(req));
      res.json({ ok: true, logs: (room.logs || []).slice(-200) });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  remoteRouter.post("/checkpoint", async (req, res) => {
    try {
      const body = req.body || {};
      const result = await createCheckpoint({
        id: String(body.roomId || ""),
        token: String(body.token || ""),
        label: body.label,
        username: body.username,
      });
      res.json({ ok: true, ...result });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  remoteRouter.post("/rollback", async (req, res) => {
    try {
      const body = req.body || {};
      const room = await rollbackRoom({
        id: String(body.roomId || ""),
        token: String(body.token || ""),
        checkpointId: String(body.checkpointId || ""),
        username: body.username,
      });
      res.json({ ok: true, room });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  remoteRouter.post("/approve", async (req, res) => {
    try {
      const body = req.body || {};
      const room = await approveMember({
        id: String(body.roomId || ""),
        token: String(body.token || ""),
        username: body.username,
      });
      res.json({ ok: true, room });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  remoteRouter.post("/deny", async (req, res) => {
    try {
      const body = req.body || {};
      const room = await denyMember({
        id: String(body.roomId || ""),
        token: String(body.token || ""),
        username: body.username,
      });
      res.json({ ok: true, room });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  remoteRouter.post("/host", async (req, res) => {
    try {
      const body = req.body || {};
      const room = await transferHost({ id: String(body.roomId || ""), token: String(body.token || ""), newHost: body.newHost });
      res.json({ ok: true, room });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  remoteRouter.delete("/room", async (req, res) => {
    try {
      const result = await removeRoom({ id: String(req.query.roomId || req.body?.roomId || ""), token: tokenOf(req) });
      res.json(result);
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  /* The local app gets every route plus the local-only helpers. */
  const router = express.Router();
  router.use(remoteRouter);

  router.get("/rooms", async (req, res) => {
    try {
      const store = await load();
      // The public shape hides the credential of a locked room, which is right
      // for anything another member can read. This route is the host's own
      // loopback API (the LAN listener exposes only remoteRouter), and the host
      // legitimately needs its own token to copy an invite or to hand the
      // password to an approved member over chat. Without it, "accept the join
      // request" delivered an empty password and the join was refused.
      const rooms = store.rooms.map((room) => {
        const open = publicRoom(room);
        return room.locked ? { ...open, token: room.token } : open;
      });
      res.json({ ok: true, rooms, port: COLLAB_PORT, addresses: localAddresses() });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  router.post("/rooms", async (req, res) => {
    try {
      const body = req.body || {};
      const room = await createRoom({
        root: String(body.root || ""),
        name: body.name,
        host: body.host,
        hostUrl: body.hostUrl,
        openHouse: body.openHouse,
        password: body.password,
      });
      // The creator must receive the credential it just set (or was given): a
      // locked room's public shape hides the token, and without it the host
      // could not copy an invite, publish the session, or approve a member
      // without keeping the password in some other place. This route is the
      // host's own loopback API; the LAN listener never exposes it.
      const created = publicRoom(room);
      res.json({
        ok: true,
        room: room.locked ? { ...created, token: room.token } : created,
        port: COLLAB_PORT,
      });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  router.post("/refresh", async (req, res) => {
    try {
      const body = req.body || {};
      const result = await refreshRoom(String(body.roomId || ""), String(body.token || ""));
      res.json({ ok: true, ...result });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  router.post("/diff", async (req, res) => {
    try {
      const body = req.body || {};
      const result = await localDiff({ root: String(body.root || ""), manifest: body.manifest });
      res.json({ ok: true, ...result });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  /*
   * Put the collaboration bridge into a project that was just downloaded.
   *
   * A member who lands the host's files has the package on disk, but Unity
   * only resolves a local package when Packages/manifest.json names it. Until
   * this runs, the downloaded project cannot talk to the applet at all: no
   * presence orbs, no console relay, no compile hand-off.
   */
  router.post("/install-package", async (req, res) => {
    try {
      const rootValue = String(req.body?.root || "").trim();
      if (!rootValue) throw new Error("A local project folder is required.");
      const root = path.resolve(rootValue);
      if (!fssync.existsSync(root)) throw new Error("That project folder does not exist yet.");
      await ensureBridgePackage(root);
      const target = path.join(root, "Packages", "com.twilightstudio.creatorstudio");
      const installed = fssync.existsSync(target);
      let version = "";
      try {
        version = String(
          JSON.parse(await fs.readFile(path.join(target, "package.json"), "utf8")).version || "",
        );
      } catch {
        version = "";
      }
      res.json({ ok: installed, installed, version });
    } catch (error) {
      failWith(res, error, 400);
    }
  });

  /*
   * Removing a file the host no longer has.
   *
   * A member who pulls the project must not keep a script the host deleted,
   * or their build drifts. Local-only, clamped inside the chosen folder, and
   * it refuses to touch anything outside it.
   */
  router.post("/delete-file", async (req, res) => {
    try {
      const rootValue = String(req.body?.root || req.query.root || "").trim();
      if (!rootValue) throw new Error("A local project folder is required.");
      const root = path.resolve(rootValue);
      const relative = safeRelative(String(req.body?.path || req.query.path || ""));
      if (!relative) throw new Error("A project-relative path is required.");
      const target = path.resolve(root, relative.split("/").join(path.sep));
      if (!target.startsWith(root + path.sep)) throw new Error("Refusing to delete outside the project folder.");
      if (!fssync.existsSync(target)) return res.json({ ok: true, path: relative, removed: false });
      await fs.rm(target, { force: true });
      res.json({ ok: true, path: relative, removed: true });
    } catch (error) {
      failWith(res, error, 400);
    }
  });

  /*
   * Landing a file that arrived over the peer link.
   *
   * This is deliberately a local-only route: the bytes are already on this
   * machine because the browser received them, and they belong in a folder
   * this user picked. The path is clamped inside that folder, and the write
   * goes through a temp file so a dropped transfer can never leave a
   * half-written .cs or .unity file that Unity would fail to compile.
   */
  router.post("/write-file", express.raw({ type: "*/*", limit: "900mb" }), async (req, res) => {
    try {
      const rootValue = String(req.query.root || "").trim();
      if (!rootValue) throw new Error("A local project folder is required.");
      const root = path.resolve(rootValue);
      const relative = safeRelative(decodeURIComponent(String(req.query.path || "")));
      const target = path.resolve(root, relative.split("/").join(path.sep));
      if (target !== root && !target.startsWith(root + path.sep)) {
        throw new Error("Refusing to write outside the project folder.");
      }
      if (!Buffer.isBuffer(req.body)) throw new Error("The upload body must be raw bytes.");
      await fs.mkdir(path.dirname(target), { recursive: true });
      const temp = target + ".twix-incoming";
      await fs.writeFile(temp, req.body);
      await fs.rename(temp, target);
      res.json({ ok: true, path: relative, bytes: req.body.length });
    } catch (error) {
      failWith(res, error, 400);
    }
  });

  router.post("/approve", async (req, res) => {
    try {
      const body = req.body || {};
      const room = await approveMember({
        id: String(body.roomId || ""),
        token: String(body.token || ""),
        username: body.username,
      });
      res.json({ ok: true, room });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  router.post("/deny", async (req, res) => {
    try {
      const body = req.body || {};
      const room = await denyMember({
        id: String(body.roomId || ""),
        token: String(body.token || ""),
        username: body.username,
      });
      res.json({ ok: true, room });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  router.post("/join-remote", async (req, res) => {
    try {
      const body = req.body || {};
      const base = String(body.remoteUrl || "").replace(/\/+$/, "");
      const response = await fetch(base + "/join", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ roomId: body.roomId, token: body.token, username: body.username, projectName: body.projectName }),
        signal: AbortSignal.timeout(15000),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "The host refused the join request.");
      const local = body.root ? await scanProject(String(body.root)) : { files: {} };
      const diff = diffManifests(local, data.manifest);
      res.json({ ok: true, room: data.room, manifest: data.manifest, diff, pending: Boolean(data.pending) });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  /*
   * Live transfer progress for the LAN path.
   *
   * The peer-link download reports real byte progress, but a member pulling
   * over HTTP only ever saw the renderer's fake timer. The pull already knows
   * how many files it has done, so that number is published here for the
   * applet to poll while the request is in flight.
   */
  const transferProgress = new Map();

  function reportTransfer(roomId, patch) {
    const key = String(roomId || "");
    if (!key) return;
    const previous = transferProgress.get(key) || { percent: 0, done: 0, total: 0 };
    transferProgress.set(key, {
      ...previous,
      ...patch,
      at: Date.now(),
      running: patch.running !== undefined ? patch.running : true,
    });
  }

  router.get("/transfer", (req, res) => {
    const key = String(req.query.roomId || "");
    const entry = transferProgress.get(key) || null;
    // An abandoned transfer must not look live forever.
    if (entry && Date.now() - entry.at > 60000) entry.running = false;
    res.json({ ok: true, transfer: entry });
  });

  router.post("/pull", async (req, res) => {
    try {
      const body = req.body || {};
      const roomId = String(body.roomId || "");
      reportTransfer(roomId, { direction: "pull", percent: 0, done: 0, total: 0, running: true });
      const result = await pullFromRemote({
        remoteUrl: body.remoteUrl,
        roomId,
        token: String(body.token || ""),
        root: String(body.root || ""),
        onProgress: (percent, done, total) =>
          reportTransfer(roomId, { direction: "pull", percent, done, total, running: true }),
      });
      reportTransfer(roomId, {
        direction: "pull",
        percent: 100,
        done: result.downloaded || 0,
        total: result.total || 0,
        running: false,
      });
      res.json({ ok: true, ...result });
    } catch (error) {
      reportTransfer(String(req.body?.roomId || ""), { running: false, error: error.message });
      res.status(400).json({ error: error.message });
    }
  });

  router.post("/push", async (req, res) => {
    try {
      const body = req.body || {};
      const roomId = String(body.roomId || "");
      reportTransfer(roomId, { direction: "push", percent: 0, done: 0, total: 0, running: true });
      const result = await pushToRemote({
        remoteUrl: body.remoteUrl,
        roomId,
        token: String(body.token || ""),
        root: String(body.root || ""),
        onProgress: (percent, done, total) =>
          reportTransfer(roomId, { direction: "push", percent, done, total, running: true }),
      });
      reportTransfer(roomId, {
        direction: "push",
        percent: 100,
        done: result.uploaded || 0,
        total: result.total || 0,
        running: false,
      });
      res.json({ ok: true, ...result });
    } catch (error) {
      reportTransfer(String(req.body?.roomId || ""), { running: false, error: error.message });
      res.status(400).json({ error: error.message });
    }
  });

  router.post("/notebook", async (req, res) => {
    try {
      const body = req.body || {};
      const notebook = await saveNotebook({
        id: String(body.roomId || ""),
        token: String(body.token || ""),
        text: body.text,
        author: body.author || body.username,
      });
      res.json({ ok: true, notebook });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  router.post("/console", async (req, res) => {
    try {
      const body = req.body || {};
      const result = await pushConsole({
        id: String(body.roomId || ""),
        token: String(body.token || ""),
        entries: body.entries,
        author: body.author || body.username,
      });
      res.json({ ok: true, ...result });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  router.delete("/console", async (req, res) => {
    try {
      const result = await clearConsole({
        id: String(req.query.roomId || req.body?.roomId || ""),
        token: tokenOf(req),
      });
      res.json(result);
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  function localAddresses() {
    const interfaces = os.networkInterfaces();
    const out = [];
    for (const list of Object.values(interfaces)) {
      for (const item of list || []) {
        if (item.family === "IPv4" && !item.internal) out.push(item.address);
      }
    }
    return out;
  }

  return {
    router,
    remoteRouter,
    createRoom,
    refreshRoom,
    joinRoom,
    approveMember,
    denyMember,
    setMember,
    createCheckpoint,
    rollbackRoom,
    transferHost,
    removeMember,
    removeRoom,
    saveNotebook,
    pushConsole,
    clearConsole,
    localDiff,
    pullFromRemote,
    pushToRemote,
    scanProject,
    COLLAB_PORT,
  };
}

export { scanProject, diffManifests, COLLAB_PORT };
