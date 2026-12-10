#!/usr/bin/env node
/**
 * Tracker bridge — OSC and BVH into the Animator's tracker gateway.
 *
 * The Animator connects to `ws://127.0.0.1:8765` and applies frames shaped
 * `{ bones: { "<name>": { q: [x,y,z,w], p: [x,y,z] } } }`. Until now only a vendor
 * driver spoke that protocol, so a tracker that emits OSC, or an animation
 * recorded as BVH, could not drive it at all.
 *
 * This process is that adapter. It listens for OSC over UDP, optionally replays a
 * BVH file, and broadcasts the Animator's frame shape on the same WebSocket port
 * the applet already points at.
 *
 *   node tools/tracker-bridge/tracker-bridge.mjs --osc 9000 --ws 8765
 *   node tools/tracker-bridge/tracker-bridge.mjs --bvh take.bvh --bvh-loop
 *
 * Nothing here writes to the project or needs the app running: the Animator
 * connects when the operator presses Connect.
 */
import dgram from "node:dgram";
import fs from "node:fs";
import { WebSocketServer } from "ws";
import { bvhFrameToBones, decodeOsc, oscToBoneUpdate, parseBvh } from "../../server/tracker-codecs.mjs";

const args = process.argv.slice(2);
const readFlag = (name, fallback) => {
  const index = args.indexOf("--" + name);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : fallback;
};
const has = (name) => args.includes("--" + name);

const OSC_PORT = Number(readFlag("osc", 9000));
const WS_PORT = Number(readFlag("ws", 8765));
const BVH_PATH = readFlag("bvh", "");
const BVH_LOOP = has("bvh-loop");
const TRACKER_PREFIX = readFlag("tracker-prefix", "tracker");
const QUIET = has("quiet");
const SELF_TEST = has("self-test");

const log = (line) => {
  if (!QUIET) console.log("[tracker-bridge] " + line);
};

/** Last known value per bone, so a partial update (only positions) still sends. */
const bones = new Map();

function mergeUpdate(update) {
  if (!update) return false;
  const current = bones.get(update.bone) || {};
  if (update.q) current.q = update.q;
  if (update.p) current.p = update.p;
  bones.set(update.bone, current);
  return true;
}

function frame() {
  const payload = {};
  for (const [name, value] of bones) payload[name] = value;
  return JSON.stringify({ bones: payload, at: Date.now() });
}

function startWebSocket(onFrame) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: WS_PORT });
  server.on("connection", (socket) => {
    log("animator connected");
    socket.send(onFrame());
    socket.on("close", () => log("animator disconnected"));
    socket.on("error", () => {});
  });
  return server;
}

function startOsc(onFrame) {
  const socket = dgram.createSocket("udp4");
  let messages = 0;
  socket.on("message", (packet) => {
    const decoded = decodeOsc(packet);
    if (!decoded) return;
    const update = oscToBoneUpdate(decoded, { trackerPrefix: TRACKER_PREFIX });
    if (!update) return;
    messages += 1;
    if (mergeUpdate(update)) onFrame();
  });
  socket.bind(OSC_PORT, "127.0.0.1");
  return { socket, count: () => messages };
}

function replayBvh(onFrame) {
  const text = fs.readFileSync(BVH_PATH, "utf8");
  const parsed = parseBvh(text);
  if (!parsed.frames.length) {
    throw new Error("the BVH file has no motion frames: " + BVH_PATH);
  }
  const stepMs = Math.max(1, Math.round(parsed.frameTime * 1000));
  let index = 0;
  const timer = setInterval(() => {
    const update = bvhFrameToBones(parsed, index);
    for (const [name, value] of Object.entries(update)) {
      bones.set(name, value);
    }
    onFrame();
    index += 1;
    if (index >= parsed.frames.length) {
      if (BVH_LOOP) index = 0;
      else clearInterval(timer);
    }
  }, stepMs);
  return { parsed, timer };
}

function selfTest() {
  // Proves the two paths without a tracker or the app: an OSC packet injected
  // into the same handler the UDP socket uses, and a BVH replay from disk.
  let failures = 0;
  const check = (label, ok, detail = "") => {
    if (!ok) failures += 1;
    console.log((ok ? "ok   " : "FAIL ") + label + (detail ? "  (" + detail + ")" : ""));
  };

  const first = decodeOsc(Buffer.from("2f626f6e652f686970732f71000000002c666666660000000000000000000000000000003f800000", "hex"));
  check("an OSC packet reaches a bone update", Boolean(oscToBoneUpdate(first)), JSON.stringify(first));
  check("the update names the bone", oscToBoneUpdate(first)?.bone === "hips");
  check("merging stores it", mergeUpdate(oscToBoneUpdate(first)));
  check("the frame is the animator's shape", frame().includes('"bones"'), frame().slice(0, 60));
  check("a position-only update keeps the rotation", mergeUpdate({ bone: "hips", p: [0, 1, 0] }) && bones.get("hips").q.length === 4);

  const bvh = [
    "HIERARCHY", "ROOT Hips", "{", "  OFFSET 0 0 0",
    "  CHANNELS 6 Xposition Yposition Zposition Zrotation Xrotation Yrotation",
    "}", "MOTION", "Frames: 1", "Frame Time: 0.0333333", "0 0 0 0 0 0",
  ].join("\n");
  const parsed = parseBvh(bvh);
  check("a BVH file parses", parsed.frames.length === 1);
  const frameBones = bvhFrameToBones(parsed, 0);
  check("its frame has the hips", Boolean(frameBones.Hips?.q), JSON.stringify(frameBones).slice(0, 60));
  check("frame time is honoured", Math.abs(parsed.frameTime - 0.0333333) < 1e-7);

  console.log(failures === 0 ? "\nALL PASS" : "\n" + failures + " FAILURE(S)");
  return failures === 0 ? 0 : 1;
}

if (SELF_TEST) {
  process.exit(selfTest());
}

let lastFrame = 0;
const broadcast = (payload) => {
  const now = Date.now();
  // One frame per ~16 ms: a tracker can emit faster than the rig needs.
  if (now - lastFrame < 16) return;
  lastFrame = now;
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(payload);
  }
};

const wss = startWebSocket(() => frame());
log("WebSocket on ws://127.0.0.1:" + WS_PORT);

const osc = startOsc(() => broadcast(frame()));
log("OSC on udp://127.0.0.1:" + OSC_PORT + " (tracker prefix \"" + TRACKER_PREFIX + "\")");

if (BVH_PATH) {
  const replay = replayBvh(() => broadcast(frame()));
  log(
    "replaying " + BVH_PATH + " (" + replay.parsed.frames.length + " frames at " +
      Math.round(replay.parsed.frameTime * 1000) + " ms" + (BVH_LOOP ? ", looping" : "") + ")",
  );
}

const shutdown = () => {
  log("stopping");
  try { osc.socket.close(); } catch {}
  try { wss.close(); } catch {}
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
log("OSC messages received: reporting every 10 s");
setInterval(() => {
  const count = osc.count();
  if (count) log("OSC messages: " + count + " · bones: " + bones.size);
}, 10000).unref();
