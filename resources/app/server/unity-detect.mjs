/**
 * Finding the Unity project a running editor has open.
 *
 * Two testers reported "No running Unity editor detected", which blocks hosting.
 * Detection had two holes:
 *
 *  - Windows was read with `wmic`, which recent Windows builds no longer ship, so
 *    the query failed silently and returned nothing at all;
 *  - the Linux reader only accepted `-projectPath`, but Unity Hub opens a
 *    freshly created project with `-createproject`, and it matched any line
 *    containing "Unity" (including this app's own command line).
 *
 * The parsing lives here, pure and tested, so both platforms answer the same
 * questions the same way.
 */

/** Processes that are Unity but never own a project window. */
const NOT_AN_EDITOR = /-batchmode\b|-nographics\b|-adb2\b|unity[ _]?bug[ _]?reporter|crashreportclient|licensing\.client/i;

/** `-projectPath <dir>` / `-createproject <dir>`, quoted or not. */
const PROJECT_ARG = /-(?:projectpath|createproject)\s+(?:"([^"]*)"|'([^']*)'|([^\s]+))/i;

/**
 * The project root carried by one command line, or "" when this process is not
 * an editor with a project.
 */
export function unityProjectFromCommandLine(commandLine) {
  const text = String(commandLine || "");
  if (!text.trim()) return "";
  if (NOT_AN_EDITOR.test(text)) return "";
  const match = text.match(PROJECT_ARG);
  if (!match) return "";
  return String(match[1] || match[2] || match[3] || "").trim();
}

/**
 * One line of process output → { processId, root } or null.
 *
 * Windows accepts two shapes so the caller can use either tool:
 *   "1234|<command line>"                       (Get-CimInstance projection)
 *   "Node,CommandLine,ProcessId"                (wmic /format:csv)
 * Linux accepts `ps -eo pid=,args=` / `pgrep -af` lines: "<pid> <command line>".
 */
export function parseUnityProcessLine(line, platform = "win32") {
  const text = String(line || "");
  if (!text.trim()) return null;

  if (platform === "win32") {
    const pipe = text.indexOf("|");
    if (pipe > 0) {
      const pid = Number(text.slice(0, pipe).trim());
      const root = unityProjectFromCommandLine(text.slice(pipe + 1));
      if (!root) return null;
      return { processId: Number.isFinite(pid) ? pid : null, root };
    }
    const fields = text.split(",");
    if (fields.length < 3) return null;
    const pid = Number(fields[fields.length - 1].trim());
    const commandLine = fields.slice(1, -1).join(",");
    const root = unityProjectFromCommandLine(commandLine);
    if (!root) return null;
    return { processId: Number.isFinite(pid) ? pid : null, root };
  }

  const head = text.trim().match(/^(\d+)\s+(.*)$/);
  if (!head) return null;
  // The executable has to actually be Unity, not merely contain the word.
  if (!/(^|[\s/\\])Unity(\s|$)/i.test(head[2])) return null;
  const root = unityProjectFromCommandLine(head[2]);
  if (!root) return null;
  return { processId: Number(head[1]), root };
}

/** Every project found in a block of process output, de-duplicated by path. */
export function parseUnityProcessList(text, platform = "win32") {
  const found = [];
  const seen = new Set();
  for (const line of String(text || "").split(/\r?\n/)) {
    const parsed = parseUnityProcessLine(line, platform);
    if (!parsed) continue;
    const key = parsed.root.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    found.push(parsed);
  }
  return found;
}
