/**
 * Pull the host editor's scene deltas into the app's per-room store.
 *
 * The bridge is a server, so the app polls it — the editor never needs to know
 * where the app lives. One poller per hosted room, at a rate well below the
 * bridge's own 0.5 s scan: a poll that arrives before the editor has scanned
 * simply returns nothing new and costs one tiny request.
 */

const POLL_MS = 1000;
const TIMEOUT_MS = 1500;

/** @returns {{ stop: () => void, state: () => { version: number, polls: number, applied: number, error: string } }} */
export function startSceneDeltaPoller({ roomId, port, apply, onError }) {
  let stopped = false;
  let since = 0;
  let timer = null;
  let polls = 0;
  let applied = 0;
  let error = "";
  let busy = false;

  const tick = async () => {
    if (stopped || busy) return;
    busy = true;
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
      const response = await fetch(
        `http://127.0.0.1:${port}/scene-delta?since=${since}`,
        { signal: controller.signal },
      ).finally(() => clearTimeout(timeout));
      if (!response.ok) throw new Error("bridge answered HTTP " + response.status);
      const payload = await response.json();
      polls += 1;
      const objects = Array.isArray(payload?.objects) ? payload.objects : [];
      const version = Number(payload?.version || 0);
      if (objects.length) {
        const result = apply(roomId, objects);
        applied += Number(result?.applied || 0);
      }
      // Advance past everything the editor has produced, whether or not we could
      // use it, so a bad entry cannot wedge the poller on the same version.
      if (version > since) since = version;
      if (error) error = "";
    } catch (reason) {
      // A closed editor is normal: remember why, keep polling quietly.
      const message = String(reason?.name === "AbortError" ? "timed out" : reason?.message || reason);
      if (message !== error) {
        error = message;
        if (onError) onError(roomId, message);
      }
    } finally {
      busy = false;
      if (!stopped) timer = setTimeout(tick, POLL_MS);
    }
  };

  void tick();
  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
    state() {
      return { version: since, polls, applied, error };
    },
  };
}
