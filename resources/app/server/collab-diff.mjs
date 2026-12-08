/**
 * Manifest comparison for the Unity project sync.
 *
 * Written from the **downloader's** point of view, and that naming has already
 * caused one production bug (the push path used `added`, which are files the
 * *host* has and this machine does not, and then tried to read them).
 *
 *   added   - the host has it, this machine does not      (download it)
 *   deleted - this machine has it, the host does not      (upload it, or remove it)
 *   changed - both have it, the bytes differ
 *   same    - both have it, the bytes agree
 *
 * Pure, so `npm run test:collab-diff` can pin every branch.
 */

function differs(remote, mine) {
  // sha1 is only computed for files up to the scan limit. When both sides have
  // a hash, compare it; otherwise fall back to the size. The previous check only
  // consulted the size when the *remote* entry lacked a hash, so a large local
  // file (no hash) against a hashed remote entry was reported "same" forever and
  // never re-synced.
  if (remote && remote.sha1 && mine && mine.sha1) return remote.sha1 !== mine.sha1;
  return Number(remote?.size ?? -1) !== Number(mine?.size ?? -2);
}

export function diffManifests(local, remote) {
  const changed = [];
  const added = [];
  const deleted = [];
  const same = [];
  const remoteFiles = (remote && remote.files) || {};
  const localFiles = (local && local.files) || {};
  for (const [relative, entry] of Object.entries(remoteFiles)) {
    const mine = localFiles[relative];
    if (!mine) added.push(relative);
    else if (differs(entry, mine)) changed.push(relative);
    else same.push(relative);
  }
  for (const relative of Object.keys(localFiles)) {
    if (!remoteFiles[relative]) deleted.push(relative);
  }
  return {
    changed,
    added,
    deleted,
    same,
    changedCount: changed.length + added.length,
    different: changed.length + added.length + deleted.length,
  };
}
