/**
 * Scene deltas: object-level changes from the Unity bridge.
 *
 * The collaboration sync is file-based — the host rescans, the member pulls the
 * changed files, then the editor refreshes and recompiles. That works, but the
 * member's Scene view only settles after a whole asset pass.
 *
 * A delta is the small half of that: the editor reports what moved (path,
 * position, rotation, scale, active state), the app keeps the latest value per
 * object per session, and a member can apply it without touching files.
 *
 * This module is the bookkeeping only — pure, so the merge rules are testable
 * without a Unity editor, a room or a socket.
 */

export function emptySceneState() {
  return { version: 0, objects: {}, updatedAt: 0 };
}

/** A delta is only useful when it names a path and carries at least one field. */
export function isUsableDelta(delta) {
  if (!delta || typeof delta.path !== "string" || !delta.path.trim()) return false;
  return (
    Array.isArray(delta.position) ||
    Array.isArray(delta.rotation) ||
    Array.isArray(delta.scale) ||
    typeof delta.active === "boolean"
  );
}

function triple(value) {
  if (!Array.isArray(value) || value.length < 3) return null;
  const parsed = [Number(value[0]), Number(value[1]), Number(value[2])];
  return parsed.every((entry) => Number.isFinite(entry)) ? parsed : null;
}

/**
 * Apply one delta to the session state.
 *
 * Later values win per field: a delta that only carries a position must not
 * erase the rotation the editor sent a moment earlier. The version moves on every
 * accepted change so a poller can tell "nothing new" from "everything new".
 */
export function applySceneDelta(state, incoming, now = Date.now()) {
  if (!isUsableDelta(incoming)) return { state, changed: false };
  const path = incoming.path.trim();
  const previous = state.objects[path] || { path };
  const next = { ...previous, path, at: now };
  let changed = false;

  const position = triple(incoming.position);
  if (position) {
    next.position = position;
    changed = true;
  }
  const rotation = triple(incoming.rotation);
  if (rotation) {
    next.rotation = rotation;
    changed = true;
  }
  const scale = triple(incoming.scale);
  if (scale) {
    next.scale = scale;
    changed = true;
  }
  if (typeof incoming.active === "boolean") {
    next.active = incoming.active;
    changed = true;
  }
  if (incoming.from) next.from = String(incoming.from);
  if (!changed) return { state, changed: false };

  return {
    state: {
      version: state.version + 1,
      objects: { ...state.objects, [path]: next },
      updatedAt: now,
    },
    changed: true,
  };
}

/** Apply a batch, counting only the deltas that actually changed something. */
export function applySceneDeltas(state, incoming, now = Date.now()) {
  let current = state;
  let applied = 0;
  for (const delta of incoming || []) {
    const result = applySceneDelta(current, delta, now);
    current = result.state;
    if (result.changed) applied += 1;
  }
  return { state: current, applied };
}

/**
 * What a member needs: every object, or only the ones newer than a version they
 * already have. `since` is a version, not a timestamp, so a clock skew between
 * two machines cannot hide an update.
 */
export function sceneDeltasSince(state, since) {
  const objects = Object.values(state.objects);
  return {
    version: state.version,
    objects: since > 0 ? objects.filter((object) => (object.at || 0) > 0) : objects,
    full: since <= 0,
  };
}
