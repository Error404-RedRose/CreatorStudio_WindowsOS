/**
 * Cross-agent awareness bus for Creator Studio.
 *
 * Every agent that runs through Creator Studio reports a heartbeat per tool
 * call (AI Coding Engine, console OpenCode/Claude sessions, the 3D assistant,
 * MCP workers). The bus keeps:
 *   - live agents: current task, tool, touched files, last summary
 *   - short notes agents post to each other (handoff / warning / claim)
 *   - path claims so two sessions do not silently edit the same file
 *   - a searchable index of linked conversation sessions (OpenCode panels,
 *     console OpenCode, Claude CLI, and anything published through
 *     /api/agents/ingest), so one model can recall what another chat decided.
 *
 * Everything here is best-effort: a failure must never block a model or tool.
 */
import fs from "node:fs";
import path from "node:path";

const FRESH_MS = 12 * 60 * 1000;
const NOTE_LIMIT = 200;
const CLAIM_TTL_MS = 20 * 60 * 1000;
const SESSION_LIMIT = 150;
const MAX_SESSION_MESSAGES = 60;
const MAX_MESSAGE_CHARS = 1400;
const MAX_BRIEFING_CHARS = 2200;

const stable = (value, max = 240) =>
  String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
const normPath = (value) =>
  String(value ?? "")
    .replace(/\\/g, "/")
    .replace(/\/+$/, "")
    .toLowerCase();
const relPath = (value) =>
  String(value ?? "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .slice(0, 240);
const tokenize = (value) =>
  [
    ...new Set(
      String(value ?? "")
        .toLowerCase()
        .split(/[^a-z0-9_./\\-]+/)
        .filter((word) => word.length >= 3 && !STOP_WORDS.has(word)),
    ),
  ].slice(0, 24);
const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "you", "are", "was", "were", "have", "has",
  "not", "but", "from", "they", "them", "then", "than", "into", "your", "our", "its", "all",
  "can", "will", "would", "should", "could", "about", "there", "what", "when", "where", "how",
  "please", "need", "needs", "want", "just", "also", "make", "made", "use", "using", "used",
  "code", "file", "files", "work", "working", "session", "chat", "message", "messages",
]);

function timeAgo(at) {
  const seconds = Math.max(0, Math.round((Date.now() - Number(at || 0)) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h ago`;
  return `${Math.round(seconds / 86400)}d ago`;
}

export function createAgentBus({ dataDir = "", log = () => {} } = {}) {
  const stateFile = dataDir ? path.join(dataDir, "agent-bus.json") : "";
  const sessionDir = dataDir ? path.join(dataDir, "agent-sessions") : "";
  const agents = new Map(); // id -> record
  const notes = new Map(); // projectId -> note[]
  const claims = new Map(); // `${projectId}|${pathLower}` -> claim
  const sessions = new Map(); // id -> session record
  let saveTimer = null;
  let sessionsDirty = false;

  /* ---------------------------------------------------------------- */
  /* Persistence                                                       */
  /* ---------------------------------------------------------------- */

  function scheduleSave() {
    if (!stateFile || saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      saveNow();
    }, 1200);
  }

  function saveNow() {
    if (!stateFile) return;
    try {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      const payload = {
        version: 1,
        savedAt: new Date().toISOString(),
        agents: [...agents.values()],
        notes: [...notes.entries()].flatMap(([projectId, list]) =>
          list.map((note) => ({ ...note, projectId })),
        ),
        claims: [...claims.values()],
      };
      fs.writeFileSync(stateFile, JSON.stringify(payload), "utf8");
      if (sessionsDirty) flushSessions();
    } catch (error) {
      log("warning", "agents", "state save failed", { message: error.message });
    }
  }

  function load() {
    if (!stateFile) return;
    try {
      const raw = fs.readFileSync(stateFile, "utf8");
      const payload = JSON.parse(raw);
      const cutoff = Date.now() - 6 * 60 * 60 * 1000;
      for (const agent of payload?.agents || []) {
        if (!agent?.id || !agent.projectId) continue;
        if (Number(agent.lastActivity || 0) < cutoff) continue;
        agents.set(agent.id, agent);
      }
      for (const note of payload?.notes || []) {
        if (!note?.projectId || !note.text) continue;
        pushNote(note.projectId, note);
      }
      for (const claim of payload?.claims || []) {
        if (!claim?.path || !claim.projectId) continue;
        if (Date.now() - Number(claim.at || 0) > CLAIM_TTL_MS) continue;
        claims.set(`${claim.projectId}|${normPath(claim.path)}`, claim);
      }
    } catch {}
    loadSessions();
  }

  function loadSessions() {
    if (!sessionDir) return;
    try {
      if (!fs.existsSync(sessionDir)) return;
      const files = fs
        .readdirSync(sessionDir)
        .filter((name) => name.endsWith(".json"))
        .slice(-SESSION_LIMIT);
      for (const name of files) {
        try {
          const record = JSON.parse(fs.readFileSync(path.join(sessionDir, name), "utf8"));
          if (!record?.id || !Array.isArray(record.messages)) continue;
          record.messages = record.messages.filter(
            (message) =>
              message &&
              (message.role === "user" || message.role === "assistant") &&
              typeof message.text === "string",
          );
          if (!record.messages.length) continue;
          if (!Array.isArray(record.paths)) record.paths = [];
          if (!Array.isArray(record.keywords)) record.keywords = [];
          if (typeof record.summary !== "string") record.summary = "";
          sessions.set(record.id, record);
        } catch {}
      }
      pruneSessions();
    } catch {}
  }

  function sessionFile(id) {
    const safe = String(id).replace(/[^a-zA-Z0-9_.-]+/g, "_").slice(0, 120);
    return path.join(sessionDir, `${safe}.json`);
  }

  function flushSessions() {
    if (!sessionDir) return;
    sessionsDirty = false;
    try {
      fs.mkdirSync(sessionDir, { recursive: true });
      for (const record of sessions.values()) {
        fs.writeFileSync(sessionFile(record.id), JSON.stringify(record), "utf8");
      }
    } catch (error) {
      log("warning", "agents", "session index write failed", { message: error.message });
    }
  }

  function pruneSessions() {
    if (sessions.size <= SESSION_LIMIT) return;
    const ordered = [...sessions.values()].sort((a, b) => b.updatedAt - a.updatedAt);
    for (const record of ordered.slice(SESSION_LIMIT)) {
      sessions.delete(record.id);
      try {
        fs.unlinkSync(sessionFile(record.id));
      } catch {}
    }
  }

  /* ---------------------------------------------------------------- */
  /* Live agents                                                      */
  /* ---------------------------------------------------------------- */

  function pruneAgents() {
    const nowMs = Date.now();
    for (const [id, agent] of agents) {
      if (nowMs - Number(agent.lastActivity || 0) > 6 * 60 * 60 * 1000) agents.delete(id);
    }
    for (const [key, claim] of claims) {
      if (nowMs - Number(claim.at || 0) > CLAIM_TTL_MS) claims.delete(key);
    }
  }

  function heartbeat(input = {}) {
    const id = stable(input.id || input.agentId, 120);
    const projectId = stable(input.projectId, 80);
    if (!id || !projectId) return null;
    pruneAgents();
    const previous = agents.get(id) || {};
    const record = {
      id,
      projectId,
      workspace: String(input.workspace ?? previous.workspace ?? "").slice(0, 400),
      channel: stable(input.channel || previous.channel || "mcp", 40),
      runner: stable(input.runner ?? previous.runner, 40),
      model: stable(input.model ?? previous.model, 80),
      title: stable(input.title || previous.title || id, 120),
      sessionId: stable(input.sessionId ?? previous.sessionId, 120),
      status: input.status === "working" ? "working" : "idle",
      tool: stable(input.tool ?? previous.tool, 80),
      summary: stable(input.summary ?? previous.summary, 240),
      startedAt: Number(previous.startedAt) || Date.now(),
      lastActivity: Date.now(),
    };
    const touched = new Set(Array.isArray(previous.paths) ? previous.paths : []);
    for (const item of Array.isArray(input.paths) ? input.paths : []) {
      if (item) touched.add(relPath(item));
    }
    record.paths = [...touched].slice(-12);
    agents.set(id, record);
    if (agents.size > 200) {
      const ordered = [...agents.values()].sort((a, b) => b.lastActivity - a.lastActivity);
      for (const stale of ordered.slice(200)) agents.delete(stale.id);
    }
    scheduleSave();
    return record;
  }

  function unregister(id) {
    if (!id) return;
    agents.delete(String(id));
    scheduleSave();
  }

  function live({ projectId = "", workspace = "", exclude = "", freshMs = FRESH_MS } = {}) {
    pruneAgents();
    const nowMs = Date.now();
    const wantedWorkspace = workspace ? normPath(workspace) : "";
    return [...agents.values()]
      .filter((agent) => {
        if (projectId && agent.projectId !== String(projectId)) return false;
        if (exclude && agent.id === String(exclude)) return false;
        if (nowMs - Number(agent.lastActivity || 0) > freshMs) return false;
        if (wantedWorkspace && agent.workspace && normPath(agent.workspace) !== wantedWorkspace) return false;
        return true;
      })
      .sort((a, b) => b.lastActivity - a.lastActivity);
  }

  /* ---------------------------------------------------------------- */
  /* Notes and claims                                                 */
  /* ---------------------------------------------------------------- */

  function pushNote(projectId, note) {
    const list = notes.get(projectId) || [];
    list.push(note);
    if (list.length > NOTE_LIMIT) list.splice(0, list.length - NOTE_LIMIT);
    notes.set(projectId, list);
  }

  function postNote(input = {}) {
    const projectId = stable(input.projectId, 80);
    const text = stable(input.text, 1600);
    if (!projectId || !text) return null;
    const note = {
      id: "note_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      from: stable(input.from || "agent", 120),
      fromTitle: stable(input.fromTitle || "", 120),
      to: stable(input.to || "", 120),
      topic: stable(input.topic || "info", 24),
      text,
      paths: (Array.isArray(input.paths) ? input.paths : []).map(relPath).filter(Boolean).slice(0, 12),
      at: Date.now(),
    };
    pushNote(projectId, note);
    for (const agent of agents.values()) {
      if (agent.projectId !== projectId) continue;
      if (note.to && note.to !== agent.id && note.to !== agent.sessionId) continue;
      if (agent.id === note.from) continue;
      agent.unread = (Number(agent.unread) || 0) + 1;
    }
    scheduleSave();
    return note;
  }

  function notesFor(projectId, { since = 0, limit = 12, includeAddressedTo = "" } = {}) {
    const list = notes.get(String(projectId)) || [];
    return list
      .filter((note) => Number(note.at) > Number(since || 0))
      .filter((note) => !note.to || note.to === includeAddressedTo)
      .slice(-Math.max(1, limit));
  }

  function claim(input = {}) {
    const projectId = stable(input.projectId, 80);
    const agentId = stable(input.agentId || input.id, 120);
    const paths = (Array.isArray(input.paths) ? input.paths : [input.path])
      .map(relPath)
      .filter(Boolean)
      .slice(0, 40);
    if (!projectId || !agentId || !paths.length) return { claimed: [], conflicts: [] };
    const conflicts = [];
    const claimed = [];
    for (const item of paths) {
      const key = `${projectId}|${normPath(item)}`;
      const existing = claims.get(key);
      if (existing && existing.agentId !== agentId && Date.now() - existing.at < CLAIM_TTL_MS) {
        conflicts.push(existing);
        continue;
      }
      const record = { projectId, path: item, agentId, at: Date.now() };
      claims.set(key, record);
      claimed.push(record);
    }
    scheduleSave();
    return { claimed, conflicts };
  }

  function release(input = {}) {
    const projectId = stable(input.projectId, 80);
    const agentId = stable(input.agentId || input.id, 120);
    const paths = (Array.isArray(input.paths) ? input.paths : [input.path])
      .map(relPath)
      .filter(Boolean);
    let removed = 0;
    for (const item of paths) {
      const key = `${projectId}|${normPath(item)}`;
      const existing = claims.get(key);
      if (!existing) continue;
      if (agentId && existing.agentId !== agentId) continue;
      claims.delete(key);
      removed += 1;
    }
    scheduleSave();
    return removed;
  }

  function claimsFor(projectId, { exclude = "" } = {}) {
    pruneAgents();
    return [...claims.values()]
      .filter((item) => item.projectId === String(projectId))
      .filter((item) => !exclude || item.agentId !== exclude);
  }

  function conflicts(projectId, agentId, paths = []) {
    const result = [];
    for (const item of paths) {
      const key = `${String(projectId)}|${normPath(item)}`;
      const existing = claims.get(key);
      if (!existing) continue;
      if (existing.agentId === agentId) continue;
      if (Date.now() - existing.at > CLAIM_TTL_MS) continue;
      const owner = agents.get(existing.agentId);
      result.push({
        path: existing.path,
        agentId: existing.agentId,
        title: owner?.title || existing.agentId,
        status: owner?.status || "idle",
        tool: owner?.tool || "",
        secondsAgo: Math.max(0, Math.round((Date.now() - existing.at) / 1000)),
      });
    }
    return result;
  }

  /* ---------------------------------------------------------------- */
  /* Session index (shared chat knowledge)                            */
  /* ---------------------------------------------------------------- */

  function cleanMessages(messages = []) {
    const output = [];
    for (const message of messages) {
      const role = message?.role === "assistant" ? "assistant" : message?.role === "user" ? "user" : "";
      if (!role) continue;
      const text = String(message.text || "").replace(/[ \t]+/g, " ").trim();
      if (!text) continue;
      output.push({
        role,
        text: text.slice(0, MAX_MESSAGE_CHARS),
        at: Number(message.at) || 0,
        tools: Array.isArray(message.tools) ? message.tools.slice(0, 8).map((t) => stable(t, 40)) : [],
      });
    }
    return output.slice(-MAX_SESSION_MESSAGES);
  }

  function upsertSession(input = {}) {
    const id = stable(input.id, 160);
    if (!id) return null;
    const previous = sessions.get(id) || null;
    const messages = cleanMessages(input.messages || previous?.messages || []);
    if (!messages.length && !previous) return null;
    const text = messages.map((message) => message.text).join("\n");
    const paths = [
      ...new Set(
        (String(text).match(/[a-zA-Z0-9_.\-/\\]+\.(?:cs|ts|tsx|js|mjs|json|md|txt|shader|prefab|unity|asset|mat|glb|fbx|png|jpg|mp3|wav|py|yml|yaml|html|css)/g) || [])
          .map(relPath)
          .slice(0, 40),
      ),
    ];
    const updatedAt = Number(input.updatedAt) || Number(previous?.updatedAt) || Date.now();
    const record = {
      id,
      source: stable(input.source || previous?.source || "opencode", 40),
      runner: stable(input.runner ?? previous?.runner, 40),
      projectId: stable(input.projectId ?? previous?.projectId, 80),
      workspace: String(input.workspace ?? previous?.workspace ?? "").slice(0, 400),
      sessionId: stable(input.sessionId ?? previous?.sessionId, 120),
      title: stable(input.title || previous?.title || "Untitled session", 160),
      model: stable(input.model ?? previous?.model, 80),
      createdAt: Number(input.createdAt) || Number(previous?.createdAt) || updatedAt,
      updatedAt,
      messages,
      messageCount: messages.length,
      keywords: tokenize(`${record0(input)} ${text.slice(0, 6000)}`).slice(0, 40),
      paths,
      summary: stable(
        input.summary ||
          `${lastUser(messages) || ""} ${lastAssistant(messages) || ""}`,
        600,
      ),
      indexedAt: Date.now(),
    };
    sessions.set(id, record);
    sessionsDirty = true;
    pruneSessions();
    if (sessionsDirty) {
      if (!saveTimer) {
        saveTimer = setTimeout(() => {
          saveTimer = null;
          saveNow();
        }, 1200);
      }
    }
    return record;
  }

  function record0(input) {
    return `${input.title || ""} ${input.source || ""} ${input.workspace || ""}`;
  }

  function lastUser(messages) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i].role === "user") return messages[i].text;
    }
    return "";
  }

  function lastAssistant(messages) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i].role === "assistant") return messages[i].text;
    }
    return "";
  }

  function getSession(id) {
    return sessions.get(String(id)) || null;
  }

  function sessionList({ projectId = "", workspace = "", limit = 40 } = {}) {
    const wantedWorkspace = workspace ? normPath(workspace) : "";
    return [...sessions.values()]
      .filter((session) => (!projectId || session.projectId === projectId))
      .filter(
        (session) =>
          !wantedWorkspace || !session.workspace || normPath(session.workspace) === wantedWorkspace,
      )
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, Math.max(1, limit))
      .map((session) => ({
        id: session.id,
        source: session.source,
        runner: session.runner,
        title: session.title,
        workspace: session.workspace,
        updatedAt: session.updatedAt,
        messageCount: session.messageCount,
        summary: String(session.summary || "").slice(0, 240),
      }));
  }

  function searchSessions(query, { projectId = "", workspace = "", exclude = "", limit = 4 } = {}) {
    const terms = tokenize(query);
    if (!terms.length) return [];
    const wantedWorkspace = workspace ? normPath(workspace) : "";
    const scored = [];
    for (const session of sessions.values()) {
      if (exclude && session.id === exclude) continue;
      let score = 0;
      const title = session.title.toLowerCase();
      const body = session.messages.map((message) => message.text).join("\n").toLowerCase();
      const paths = (session.paths || []).map((item) => item.toLowerCase());
      for (const term of terms) {
        if (title.includes(term)) score += 6;
        if (paths.some((item) => item.includes(term))) score += 4;
        const hits = body.split(term).length - 1;
        if (hits) score += Math.min(6, hits);
      }
      if (!score) continue;
      if (projectId && session.projectId === projectId) score += 3;
      if (wantedWorkspace && session.workspace && normPath(session.workspace) === wantedWorkspace) score += 3;
      scored.push({ session, score });
    }
    scored.sort((a, b) => b.score - a.score || b.session.updatedAt - a.session.updatedAt);
    return scored.slice(0, Math.max(1, limit)).map(({ session, score }) => ({
      id: session.id,
      source: session.source,
      runner: session.runner,
      title: session.title,
      workspace: session.workspace,
      updatedAt: session.updatedAt,
      score,
      excerpt: excerptFor(session, terms),
    }));
  }

  function excerptFor(session, terms) {
    for (let i = session.messages.length - 1; i >= 0; i -= 1) {
      const message = session.messages[i];
      // Skip tool-only placeholders such as "(used read)"; they match nothing
      // useful on their own.
      if (String(message.text || "").length < 40 || /^\(used /.test(message.text)) continue;
      const lower = message.text.toLowerCase();
      if (!terms.some((term) => lower.includes(term))) continue;
      const index = lower.indexOf(terms.find((term) => lower.includes(term)) || "");
      const start = Math.max(0, index - 120);
      return `${message.role}: ${message.text.slice(start, start + 320).replace(/\s+/g, " ").trim()}`;
    }
    const candidates = session.messages.filter(
      (message) => String(message.text || "").length >= 40 && !/^\(used /.test(message.text),
    );
    const first = candidates.find((message) => message.role === "user") || candidates[0] || session.messages[0];
    return `${first?.role || "session"}: ${String(first?.text || session.summary || "").slice(0, 220)}`;
  }

  function sessionStats({ projectId = "", workspace = "" } = {}) {
    const wantedWorkspace = workspace ? normPath(workspace) : "";
    const list = [...sessions.values()].filter(
      (session) =>
        (!projectId || session.projectId === projectId) &&
        (!wantedWorkspace || !session.workspace || normPath(session.workspace) === wantedWorkspace),
    );
    return {
      sessions: list.length,
      updatedAt: list.reduce((max, item) => Math.max(max, item.updatedAt), 0),
    };
  }

  /* ---------------------------------------------------------------- */
  /* Briefings                                                         */
  /* ---------------------------------------------------------------- */

  function agentLine(agent) {
    const bits = [
      `${agent.title || agent.id} (${[agent.channel, agent.runner, agent.model].filter(Boolean).join(" · ") || "agent"})`,
    ];
    if (agent.status === "working") {
      bits.push(agent.tool ? `working on ${agent.tool}` : "working");
    } else {
      bits.push("idle");
    }
    if (agent.summary) bits.push(agent.summary);
    if (agent.paths?.length) bits.push(`files: ${agent.paths.slice(-4).join(", ")}`);
    bits.push(timeAgo(agent.lastActivity));
    return "- " + bits.join(" · ");
  }

  function briefing({ projectId = "", workspace = "", agentId = "", query = "", includeSessions = true } = {}) {
    const others = live({ projectId, workspace, exclude: agentId, freshMs: FRESH_MS }).filter(
      (agent) => agent.id !== agentId,
    );
    const recentNotes = notesFor(projectId, { limit: 6, includeAddressedTo: agentId });
    const activeClaims = claimsFor(projectId, { exclude: agentId }).slice(0, 8);
    const relevantSessions = includeSessions && query
      ? searchSessions(query, { projectId, workspace, limit: 2 })
      : [];
    if (!others.length && !recentNotes.length && !activeClaims.length && !relevantSessions.length) {
      return { text: "", agents: 0, notes: 0, claims: 0, sessions: 0 };
    }
    const lines = [];
    if (others.length) {
      lines.push("### Other live agents in this workspace");
      lines.push(...others.slice(0, 6).map(agentLine));
    }
    if (activeClaims.length) {
      lines.push("### Files another agent currently claims");
      lines.push(
        ...activeClaims.map(
          (claim) => `- ${claim.path} · ${agents.get(claim.agentId)?.title || claim.agentId} · ${timeAgo(claim.at)}`,
        ),
      );
    }
    if (recentNotes.length) {
      lines.push("### Notes posted by other agents");
      lines.push(
        ...recentNotes.map(
          (note) =>
            `- [${note.topic}] ${note.fromTitle || note.from} (${timeAgo(note.at)}): ${note.text.slice(0, 260)}`,
        ),
      );
    }
    if (relevantSessions.length) {
      lines.push("### Linked conversation history that may matter");
      lines.push(
        ...relevantSessions.map(
          (session) =>
            `- ${session.source} session "${session.title}" (${timeAgo(session.updatedAt)}): ${session.excerpt.slice(0, 300)}`,
        ),
      );
    }
    lines.push(
      "Coordination: call coding_agent_status before a large edit, coding_agent_note to tell other sessions what you changed or intend to change, coding_agent_claim before editing a file another agent is also touching, and coding_agent_recall to search linked OpenCode/Claude sessions. Never revert another agent's work without asking the user.",
    );
    let text = lines.join("\n");
    if (text.length > MAX_BRIEFING_CHARS) text = text.slice(0, MAX_BRIEFING_CHARS - 1) + "…";
    return {
      text,
      agents: others.length,
      notes: recentNotes.length,
      claims: activeClaims.length,
      sessions: relevantSessions.length,
    };
  }

  function snapshot({ projectId = "", workspace = "", agentId = "", query = "", freshMs = FRESH_MS } = {}) {
    const others = live({ projectId, workspace, exclude: agentId, freshMs });
    return {
      ok: true,
      now: new Date().toISOString(),
      workspace,
      agents: others.map((agent) => ({
        id: agent.id,
        title: agent.title,
        channel: agent.channel,
        runner: agent.runner,
        model: agent.model,
        status: agent.status,
        tool: agent.tool,
        summary: agent.summary,
        paths: agent.paths || [],
        workspace: agent.workspace,
        secondsAgo: Math.max(0, Math.round((Date.now() - agent.lastActivity) / 1000)),
      })),
      notes: notesFor(projectId, { limit: 12, includeAddressedTo: agentId }),
      claims: claimsFor(projectId, { exclude: agentId }),
      sessions: sessionList({ projectId, workspace, limit: 12 }),
      stats: sessionStats({ projectId, workspace }),
      relevance: {
        rule: "Only agents in the same project and workspace are listed. Stale heartbeats (>12 minutes) are ignored.",
      },
    };
  }

  load();

  return {
    stateFile,
    heartbeat,
    unregister,
    live,
    postNote,
    notesFor,
    claim,
    release,
    claimsFor,
    conflicts,
    upsertSession,
    getSession,
    sessionList,
    searchSessions,
    sessionStats,
    briefing,
    snapshot,
    saveNow,
  };
}
