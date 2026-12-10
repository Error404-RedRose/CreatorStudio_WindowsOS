/**
 * OSC and BVH into the Animator's tracker frame.
 *
 * The Animator applet connects to a WebSocket gateway and expects frames shaped
 * like `{ bones: { "<name>": { q: [x,y,z,w], p: [x,y,z] } } }`. Today the only
 * thing that speaks that is a vendor driver, so anything that emits OSC (most
 * trackers) or records to BVH (most animation tools) cannot drive it at all.
 *
 * These are the two decoders, kept pure so they can be tested without a socket,
 * a tracker or an animation package. The bridge that serves them lives in
 * `tracker-bridge.mjs`.
 */

/** Read one OSC argument of the given type. Returns [value, nextOffset]. */
function readArgument(tag, buffer, offset) {
  if (tag === "f") {
    return [buffer.readFloatBE(offset), offset + 4];
  }
  if (tag === "i") {
    return [buffer.readInt32BE(offset), offset + 4];
  }
  if (tag === "d") {
    return [buffer.readDoubleBE(offset), offset + 8];
  }
  if (tag === "s") {
    const end = buffer.indexOf(0, offset);
    const text = buffer.toString("utf8", offset, end === -1 ? buffer.length : end);
    const padded = Math.ceil((end - offset + 1) / 4) * 4;
    return [text, offset + padded];
  }
  if (tag === "T") return [1, offset];
  if (tag === "F") return [0, offset];
  // Unknown tag: stop rather than misread the rest of the packet.
  return [null, buffer.length];
}

/**
 * Decode one OSC message.
 * Returns { address, args } or null when the packet is not a single message.
 * Bundles (`#bundle`) are decoded as their first contained message.
 */
export function decodeOsc(buffer, depth = 0) {
  if (!buffer || buffer.length < 4) return null;
  const head = buffer.toString("ascii", 0, Math.min(8, buffer.length));
  if (head.startsWith("#bundle")) {
    if (depth > 4) return null;
    // 16-byte bundle header, then [int32 size][element...]
    let offset = 16;
    while (offset + 4 <= buffer.length) {
      const size = buffer.readInt32BE(offset);
      offset += 4;
      if (size <= 0 || offset + size > buffer.length) break;
      const inner = decodeOsc(buffer.subarray(offset, offset + size), depth + 1);
      if (inner) return inner;
      offset += size;
    }
    return null;
  }

  const addressEnd = buffer.indexOf(0);
  if (addressEnd <= 0) return null;
  const address = buffer.toString("utf8", 0, addressEnd);
  if (!address.startsWith("/")) return null;

  let offset = Math.ceil((addressEnd + 1) / 4) * 4;
  if (offset >= buffer.length) return { address, args: [] };
  if (buffer[offset] !== 0x2c) return { address, args: [] }; // ','
  const tagsEnd = buffer.indexOf(0, offset);
  const tags = buffer.toString("ascii", offset + 1, tagsEnd === -1 ? buffer.length : tagsEnd);
  offset = Math.ceil(((tagsEnd === -1 ? buffer.length : tagsEnd) + 1) / 4) * 4;

  const args = [];
  for (const tag of tags) {
    const [value, next] = readArgument(tag, buffer, offset);
    if (value === null) break;
    args.push(value);
    offset = next;
  }
  return { address, args };
}

/** Encode one OSC message: encodeOsc("/bone/hips/q", ["f","f","f","f"], [0,0,0,1]). */
export function encodeOsc(address, tags, values) {
  const pad = (buffer) => {
    const remainder = buffer.length % 4;
    return remainder === 0 ? buffer : Buffer.concat([buffer, Buffer.alloc(4 - remainder)]);
  };
  const addressPart = pad(Buffer.from(address + "\u0000", "utf8"));
  const tagPart = pad(Buffer.from("," + tags.join("") + "\u0000", "utf8"));
  const parts = [addressPart, tagPart];
  tags.forEach((tag, index) => {
    const value = values[index];
    if (tag === "f") {
      const buffer = Buffer.alloc(4);
      buffer.writeFloatBE(Number(value) || 0);
      parts.push(buffer);
    } else if (tag === "i") {
      const buffer = Buffer.alloc(4);
      buffer.writeInt32BE(Math.round(Number(value) || 0));
      parts.push(buffer);
    } else if (tag === "d") {
      const buffer = Buffer.alloc(8);
      buffer.writeDoubleBE(Number(value) || 0);
      parts.push(buffer);
    } else if (tag === "s") {
      parts.push(pad(Buffer.from(String(value) + "\u0000", "utf8")));
    }
  });
  return Buffer.concat(parts);
}

/**
 * Turn one decoded OSC message into a tracker frame fragment.
 *
 * Accepted addresses:
 *   /bone/<name>/q  (4 floats) · /bone/<name>/p (3 floats)
 *   /tracking/trackers/<n>/(position|rotation)  (3 floats, VRChat layout)
 *
 * Returns { bone, q?, p? } or null when the address is not a bone update.
 */
export function oscToBoneUpdate(message, options = {}) {
  if (!message || !Array.isArray(message.args)) return null;
  const trackerPrefix = String(options.trackerPrefix || "tracker");
  const address = message.address;
  const parts = address.split("/").filter(Boolean);

  // /bone/<name>/q|p
  if (parts[0] === "bone" && parts.length >= 3) {
    const name = parts[1];
    const field = parts[parts.length - 1].toLowerCase();
    if (field.startsWith("q") && message.args.length >= 4) {
      return { bone: name, q: message.args.slice(0, 4).map(Number) };
    }
    if (field.startsWith("p") && message.args.length >= 3) {
      return { bone: name, p: message.args.slice(0, 3).map(Number) };
    }
    return null;
  }

  // /tracking/trackers/<n>/position|rotation
  if (parts[0] === "tracking" && parts[1] === "trackers" && parts.length >= 4) {
    const index = parts[2];
    const field = parts[3].toLowerCase();
    const bone = trackerPrefix + index;
    if (field === "position" && message.args.length >= 3) {
      return { bone, p: message.args.slice(0, 3).map(Number) };
    }
    if (field === "rotation") {
      // Euler degrees in the VRChat layout: convert to a quaternion.
      const [x, y, z] = message.args.slice(0, 3).map((value) => (Number(value) * Math.PI) / 180);
      const qx = Math.sin(x / 2) * Math.cos(y / 2) * Math.cos(z / 2) - Math.cos(x / 2) * Math.sin(y / 2) * Math.sin(z / 2);
      const qy = Math.cos(x / 2) * Math.sin(y / 2) * Math.cos(z / 2) + Math.sin(x / 2) * Math.cos(y / 2) * Math.sin(z / 2);
      const qz = Math.cos(x / 2) * Math.cos(y / 2) * Math.sin(z / 2) - Math.sin(x / 2) * Math.sin(y / 2) * Math.cos(z / 2);
      const qw = Math.cos(x / 2) * Math.cos(y / 2) * Math.cos(z / 2) + Math.sin(x / 2) * Math.sin(y / 2) * Math.sin(z / 2);
      return { bone, q: [qx, qy, qz, qw] };
    }
  }
  return null;
}

/**
 * Parse a BVH file into its frame table.
 * Returns { channels: [{ name, channel }], frames: [{ time, values }], frameTime }.
 */
export function parseBvh(text) {
  const lines = String(text || "").split(/\r?\n/);
  const channels = [];
  const frames = [];
  let frameTime = 1 / 30;
  let expecting = false;
  let pending = "";

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("MOTION")) continue;

    if (/^Frame Time:/i.test(line)) {
      frameTime = Number(line.split(":")[1]) || frameTime;
      continue;
    }
    if (/^Frames:/i.test(line)) {
      expecting = true;
      continue;
    }

    if (!expecting) {
      // JOINT <name> opens the block; the next CHANNELS line lists its channels.
      // ROOT opens the hierarchy and JOINT opens every other block; both own channels.
      const joint = line.match(/^(?:ROOT|JOINT)\s+(\S+)/i);
      if (joint) pending = joint[1];
      const channelLine = line.match(/^CHANNELS\s+(\d+)\s+(.+)$/i);
      if (channelLine && pending) {
        const names = channelLine[2].trim().split(/\s+/);
        names.forEach((channel) => channels.push({ name: pending, channel }));
        pending = "";
      }
      continue;
    }

    // Motion data rows.
    const numbers = line.split(/\s+/).map(Number);
    if (numbers.length && numbers.every((value) => Number.isFinite(value))) {
      frames.push({ time: frames.length * frameTime, values: numbers });
    }
  }

  return { channels, frames, frameTime };
}

/**
 * Convert frame `index` of a parsed BVH into a tracker frame.
 * Rotation channels become quaternions (degrees in Euler order), positions become
 * p. Bone names come from the BVH hierarchy, so a Mixamo rig maps directly.
 */
export function bvhFrameToBones(parsed, index) {
  const frame = parsed?.frames?.[index];
  if (!frame || !parsed?.channels) return {};
  const bones = {};
  let offset = 0;
  const byJoint = new Map();
  for (const entry of parsed.channels) {
    if (!byJoint.has(entry.name)) byJoint.set(entry.name, []);
    byJoint.get(entry.name).push({ channel: entry.channel, value: frame.values[offset] });
    offset += 1;
  }

  for (const [name, entries] of byJoint) {
    const read = (prefix) => entries.filter((entry) => entry.channel.startsWith(prefix)).map((entry) => entry.value);
    const rotation = ["Xrotation", "Yrotation", "Zrotation"].map((channel) => {
      const found = entries.find((entry) => entry.channel.toLowerCase() === channel.toLowerCase());
      return found ? (found.value * Math.PI) / 180 : 0;
    });
    const position = ["Xposition", "Yposition", "Zposition"].map((channel) => {
      const found = entries.find((entry) => entry.channel.toLowerCase() === channel.toLowerCase());
      return found ? found.value : 0;
    });
    const [x, y, z] = rotation;
    const qx = Math.sin(x / 2) * Math.cos(y / 2) * Math.cos(z / 2) - Math.cos(x / 2) * Math.sin(y / 2) * Math.sin(z / 2);
    const qy = Math.cos(x / 2) * Math.sin(y / 2) * Math.cos(z / 2) + Math.sin(x / 2) * Math.cos(y / 2) * Math.sin(z / 2);
    const qz = Math.cos(x / 2) * Math.cos(y / 2) * Math.sin(z / 2) - Math.sin(x / 2) * Math.sin(y / 2) * Math.cos(z / 2);
    const qw = Math.cos(x / 2) * Math.cos(y / 2) * Math.cos(z / 2) + Math.sin(x / 2) * Math.sin(y / 2) * Math.sin(z / 2);
    const bone = { q: [qx, qy, qz, qw] };
    if (read("Xposition").length === 3 || entries.some((entry) => entry.channel.includes("position"))) {
      bone.p = position;
    }
    bones[name] = bone;
  }
  return bones;
}
