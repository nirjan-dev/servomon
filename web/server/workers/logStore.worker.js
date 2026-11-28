// Log store worker: owns the SQLite log database so synchronous node:sqlite
// work never runs on Nitro's event loop. Loaded as source text and started
// with `new Worker(source, { eval: true })` (see server/utils/logStore.ts), so
// it is a self-contained CommonJS script: no imports from the app bundle.
//
// Protocol: the main thread posts { id, op, args }; every op is synchronous
// and short, and the reply is { id, result } or { id, error }. The caller
// passes `now` with every request: the server has one clock.
"use strict";
const { createHash } = require("node:crypto");
const { mkdirSync } = require("node:fs");
const { dirname } = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { parentPort, workerData } = require("node:worker_threads");

mkdirSync(dirname(workerData.path), { recursive: true });
const db = new DatabaseSync(workerData.path);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA busy_timeout = 2000;
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    system TEXT NOT NULL,
    source TEXT NOT NULL,
    name TEXT NOT NULL,
    grant_id TEXT NOT NULL,
    mode TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    until INTEGER,
    lease_until INTEGER NOT NULL DEFAULT 0,
    ended_at INTEGER,
    end_reason TEXT,
    stop_confirmed INTEGER NOT NULL DEFAULT 1,
    replaced_by TEXT,
    applied TEXT,
    applied_reason TEXT
  );
  CREATE INDEX IF NOT EXISTS sessions_agent ON sessions (agent_id, source);
  CREATE INDEX IF NOT EXISTS sessions_system ON sessions (system, source);
  CREATE TABLE IF NOT EXISTS batches (
    agent_id TEXT NOT NULL,
    id TEXT NOT NULL,
    session TEXT NOT NULL,
    received_at INTEGER NOT NULL,
    records INTEGER NOT NULL,
    dropped INTEGER NOT NULL,
    gap TEXT,
    PRIMARY KEY (agent_id, id)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS batches_received ON batches (received_at);
  CREATE INDEX IF NOT EXISTS batches_session ON batches (session);
  CREATE TABLE IF NOT EXISTS gaps (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    system TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    source TEXT NOT NULL,
    session TEXT NOT NULL,
    from_at INTEGER NOT NULL,
    to_at INTEGER NOT NULL,
    reason TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS gaps_source ON gaps (system, source, to_at);
  CREATE INDEX IF NOT EXISTS gaps_to ON gaps (to_at);
  PRAGMA user_version = 2;
  CREATE TABLE IF NOT EXISTS records (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    system TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    source TEXT NOT NULL,
    session TEXT NOT NULL,
    received_at INTEGER NOT NULL,
    source_time INTEGER,
    stream TEXT NOT NULL,
    severity TEXT NOT NULL,
    message TEXT NOT NULL,
    truncated INTEGER NOT NULL,
    bytes INTEGER NOT NULL,
    meta TEXT
  );
  CREATE INDEX IF NOT EXISTS records_system ON records (system, seq);
  CREATE INDEX IF NOT EXISTS records_source ON records (system, source, seq);
  CREATE INDEX IF NOT EXISTS records_received ON records (received_at);
  CREATE TABLE IF NOT EXISTS attention_groups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL,
    system TEXT NOT NULL,
    source TEXT NOT NULL,
    name TEXT NOT NULL,
    rule TEXT NOT NULL,
    code TEXT NOT NULL,
    first_seen INTEGER NOT NULL,
    last_seen INTEGER NOT NULL,
    occurrences INTEGER NOT NULL DEFAULT 1,
    first_seq INTEGER NOT NULL,
    last_seq INTEGER NOT NULL,
    acknowledged_at INTEGER,
    notification TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS attention_episode ON attention_groups (agent_id, source, rule, code, id DESC);
  CREATE INDEX IF NOT EXISTS attention_last_seen ON attention_groups (last_seen);
  CREATE INDEX IF NOT EXISTS attention_group_scope ON attention_groups (system, source);
  CREATE TABLE IF NOT EXISTS attention_positions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL,
    system TEXT NOT NULL,
    source TEXT NOT NULL,
    position TEXT NOT NULL,
    received_at INTEGER NOT NULL,
    UNIQUE (agent_id, source, position)
  );
  CREATE INDEX IF NOT EXISTS attention_position_age ON attention_positions (received_at);
  CREATE INDEX IF NOT EXISTS attention_position_scope ON attention_positions (system, source);
  CREATE TABLE IF NOT EXISTS attention_formats (
    agent_id TEXT NOT NULL,
    system TEXT NOT NULL,
    source TEXT NOT NULL,
    grant_id TEXT NOT NULL,
    format TEXT NOT NULL,
    PRIMARY KEY (agent_id, source)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS attention_format_system ON attention_formats (system);
  CREATE TABLE IF NOT EXISTS attention_notifications (
    system TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL,
    last_sent INTEGER
  ) WITHOUT ROWID;

`);
db.exec(`
  CREATE TABLE IF NOT EXISTS log_access_requests (
    agent_id TEXT NOT NULL,
    system TEXT NOT NULL,
    source TEXT NOT NULL,
    request_id TEXT NOT NULL,
    destination TEXT NOT NULL,
    code_hash TEXT UNIQUE,
    state TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    until INTEGER,
    activated INTEGER NOT NULL DEFAULT 0,
    changed_at INTEGER NOT NULL,
    PRIMARY KEY (agent_id, source)
  );
  CREATE INDEX IF NOT EXISTS log_access_pending ON log_access_requests (state, expires_at, agent_id);
  CREATE INDEX IF NOT EXISTS log_access_system ON log_access_requests (system);
`);
const ACCESS_REQUEST_MS = 10 * 60_000;
const ACCESS_RETENTION_MS = 24 * 60 * 60_000;
const LEASE_MS = 60_000;
const ATTENTION_QUIET_MS = 15 * 60_000;
const ATTENTION_FRESH_MS = 60_000;
const MAX_ATTENTION_GROUPS = 4096;
const MAX_ATTENTION_POSITIONS = 32768;
for (const sql of [
  "ALTER TABLE sessions ADD COLUMN lease_until INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE sessions ADD COLUMN stop_confirmed INTEGER NOT NULL DEFAULT 1",
  "ALTER TABLE sessions ADD COLUMN replaced_by TEXT",
  "ALTER TABLE batches ADD COLUMN gap TEXT",
  "ALTER TABLE records ADD COLUMN meta TEXT",
]) {
  try {
    db.exec(sql);
  } catch {
    // already present
  }
}

function transaction(fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

const ACTIVE = "ended_at IS NULL AND (until IS NULL OR until > ?)";

function session(row) {
  return {
    session: row.id,
    agentId: row.agent_id,
    system: row.system,
    source: row.source,
    name: row.name,
    grant: row.grant_id,
    mode: row.mode,
    startedAt: row.started_at,
    until: row.until ?? null,
    leaseUntil: row.lease_until ?? (row.until ?? row.started_at + LEASE_MS),
    endedAt: row.ended_at ?? null,
    endReason: row.end_reason ?? null,
    stopConfirmed: row.stop_confirmed !== 0,
    replacedBy: row.replaced_by ?? null,
    applied: row.applied ?? "pending",
    reason: row.applied_reason ?? null,
  };
}

function accessState(row, now) {
  if (row.state === "approved-session") return row.until <= now ? "expired" : row.state;
  if ((row.state === "pending" || (row.state === "approved-reusable" && !row.activated)) && row.expires_at <= now) return "expired";
  return row.state;
}

function accessStatus(row, now) {
  const status = accessState(row, now);
  return {
    source: row.source, status, destination: row.destination, expiresAt: row.expires_at,
    until: row.until, active: row.activated === 1 && status !== "expired" && status !== "revoked",
  };
}

function entry(row) {
  let meta = null;
  if (typeof row.meta === "string" && row.meta) {
    try {
      meta = JSON.parse(row.meta);
    } catch {
      meta = null;
    }
  }
  return {
    seq: row.seq,
    receivedAt: row.received_at,
    time: row.source_time,
    source: row.source,
    sourceName: row.source_name,
    stream: row.stream,
    severity: row.severity,
    message: row.message,
    truncated: row.truncated === 1,
    ...(meta ? { meta } : {}),
  };
}

const ENTRY_COLUMNS =
  "seq, source, (SELECT s.name FROM sessions s WHERE s.id = records.session) AS source_name, received_at, source_time, stream, severity, message, truncated, bytes, meta";
const statements = {
  activeFor: db.prepare(`SELECT * FROM sessions WHERE agent_id = ? AND source = ? AND ${ACTIVE}`),
  activeOfAgent: db.prepare(`SELECT * FROM sessions WHERE agent_id = ? AND ${ACTIVE}`),
  unconfirmedOfAgent: db.prepare("SELECT * FROM sessions WHERE agent_id = ? AND ended_at IS NOT NULL AND stop_confirmed = 0"),
  confirmStop: db.prepare("UPDATE sessions SET stop_confirmed = 1 WHERE id = ?"),
  expirePastDeadline: db.prepare("UPDATE sessions SET ended_at = until, end_reason = 'expired', stop_confirmed = 1 WHERE agent_id = ? AND ended_at IS NULL AND until IS NOT NULL AND until <= ?"),
  latestOfAgent: db.prepare(
    "SELECT * FROM sessions s WHERE agent_id = ? AND started_at = (SELECT max(started_at) FROM sessions WHERE agent_id = s.agent_id AND source = s.source)",
  ),
  insertSession: db.prepare(
    `INSERT INTO sessions (id, agent_id, system, source, name, grant_id, mode, started_at, until, lease_until, stop_confirmed)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
  ),
  endSession: db.prepare("UPDATE sessions SET ended_at = ?, end_reason = ?, stop_confirmed = ?, replaced_by = ? WHERE id = ?"),
  renewLease: db.prepare("UPDATE sessions SET lease_until = ?, applied = ?, applied_reason = ? WHERE id = ?"),
  applied: db.prepare("UPDATE sessions SET applied = ?, applied_reason = ? WHERE id = ?"),
  batch: db.prepare("SELECT 1 FROM batches WHERE agent_id = ? AND id = ?"),
  insertBatch: db.prepare(
    "INSERT INTO batches (agent_id, id, session, received_at, records, dropped, gap) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ),
  insertGap: db.prepare(
    "INSERT INTO gaps (system, agent_id, source, session, from_at, to_at, reason) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ),
  gapsOfSystem: db.prepare(
    "SELECT source, session, from_at, to_at, reason FROM gaps WHERE system = ? AND to_at >= ? ORDER BY from_at DESC LIMIT 200",
  ),
  droppedOfSystem: db.prepare(
    `SELECT s.source AS source, coalesce(sum(b.dropped), 0) AS dropped, max(b.received_at) AS last_batch_at
     FROM batches b JOIN sessions s ON s.id = b.session
     WHERE s.system = ? AND b.received_at >= ? GROUP BY s.source`,
  ),
  sessionById: db.prepare(`SELECT * FROM sessions WHERE id = ? AND agent_id = ? AND source = ? AND ${ACTIVE}`),
  insertRecord: db.prepare(
    `INSERT INTO records (system, agent_id, source, session, received_at, source_time, stream, severity, message, truncated, bytes, meta)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ),
  newest: db.prepare("SELECT max(seq) AS seq FROM records WHERE system = ?"),
  record: db.prepare(`SELECT ${ENTRY_COLUMNS}, agent_id FROM records WHERE system = ? AND seq = ? AND received_at >= ?`),
  contextOlder: db.prepare(
    `SELECT ${ENTRY_COLUMNS} FROM records WHERE system = ? AND source = ? AND agent_id = ? AND seq < ? AND received_at >= ? ORDER BY seq DESC LIMIT ?`,
  ),
  contextNewer: db.prepare(
    `SELECT ${ENTRY_COLUMNS} FROM records WHERE system = ? AND source = ? AND agent_id = ? AND seq > ? AND received_at >= ? ORDER BY seq ASC LIMIT ?`,
  ),
  retained: db.prepare(
    `SELECT r.source AS source, count(*) AS entries, min(r.received_at) AS oldest, max(r.received_at) AS newest,
       (SELECT s.name FROM sessions s WHERE s.system = r.system AND s.source = r.source ORDER BY s.started_at DESC LIMIT 1) AS name
     FROM records r WHERE r.system = ? AND r.received_at >= ? GROUP BY r.source ORDER BY newest DESC`,
  ),
  expireRecords: db.prepare(
    "DELETE FROM records WHERE seq IN (SELECT seq FROM records WHERE received_at < ? ORDER BY received_at LIMIT ?)",
  ),
  expireBatches: db.prepare(
    "DELETE FROM batches WHERE (agent_id, id) IN (SELECT agent_id, id FROM batches WHERE received_at < ? LIMIT ?)",
  ),
  expireSessions: db.prepare("DELETE FROM sessions WHERE ended_at IS NOT NULL AND ended_at < ? OR (ended_at IS NULL AND until IS NOT NULL AND until < ?)"),
  expireGaps: db.prepare("DELETE FROM gaps WHERE to_at < ?"),
  deleteRecords: db.prepare("DELETE FROM records WHERE system = ?"),
  deleteBatches: db.prepare("DELETE FROM batches WHERE session IN (SELECT id FROM sessions WHERE system = ?)"),
  deleteSessions: db.prepare("DELETE FROM sessions WHERE system = ?"),
  deleteGaps: db.prepare("DELETE FROM gaps WHERE system = ?"),
  deleteAccessOfSystem: db.prepare("DELETE FROM log_access_requests WHERE system = ?"),
  accessOfAgent: db.prepare("SELECT * FROM log_access_requests WHERE agent_id = ?"),
  accessOfSource: db.prepare("SELECT * FROM log_access_requests WHERE agent_id = ? AND source = ?"),
  accessByCode: db.prepare("SELECT * FROM log_access_requests WHERE code_hash = ? AND agent_id = ?"),
  pendingAccess: db.prepare("SELECT count(*) AS count FROM log_access_requests WHERE state = 'pending' AND expires_at > ?"),
  pendingOfAgent: db.prepare("SELECT count(*) AS count FROM log_access_requests WHERE state = 'pending' AND expires_at > ? AND agent_id = ?"),
  accessCount: db.prepare("SELECT count(*) AS count FROM log_access_requests"),
  putAccess: db.prepare(
    `INSERT OR REPLACE INTO log_access_requests (agent_id, system, source, request_id, destination, code_hash, state, expires_at, changed_at)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
  ),
  decideAccess: db.prepare("UPDATE log_access_requests SET state = ?, code_hash = NULL, until = ?, changed_at = ? WHERE agent_id = ? AND source = ?"),
  activateAccess: db.prepare("UPDATE log_access_requests SET activated = 1 WHERE agent_id = ? AND source = ?"),
  expireAccess: db.prepare(
    `DELETE FROM log_access_requests WHERE rowid IN (
      SELECT rowid FROM log_access_requests
      WHERE (state <> 'approved-reusable' OR activated = 0) AND max(changed_at, expires_at, coalesce(until, 0)) <= ?
      LIMIT ?
    )`,
  ),
};

const attention = {
  position: db.prepare(
    "INSERT OR IGNORE INTO attention_positions (agent_id, system, source, position, received_at) VALUES (?, ?, ?, ?, ?)",
  ),
  episode: db.prepare(
    "SELECT id, last_seen FROM attention_groups WHERE agent_id = ? AND source = ? AND rule = ? AND code = ? ORDER BY id DESC LIMIT 1",
  ),
  repeat: db.prepare("UPDATE attention_groups SET last_seen = ?, occurrences = occurrences + 1, last_seq = ? WHERE id = ?"),
  open: db.prepare(
    `INSERT INTO attention_groups (agent_id, system, source, name, rule, code, first_seen, last_seen, first_seq, last_seq, notification)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ),
  count: db.prepare("SELECT occurrences FROM attention_groups WHERE id = ?"),
  summary: db.prepare(
    "SELECT count(*) AS groups, count(DISTINCT system) AS systems FROM attention_groups WHERE acknowledged_at IS NULL AND last_seen >= ?",
  ),
  list: db.prepare(
    `SELECT g.*,
       (SELECT seq FROM records WHERE seq = g.last_seq AND received_at >= ?) AS newest_evidence,
       (SELECT seq FROM records WHERE seq = g.first_seq AND received_at >= ?) AS oldest_evidence
     FROM attention_groups g
     WHERE (g.acknowledged_at IS NOT NULL) = ? AND g.last_seen >= ? AND g.id < ? ORDER BY g.id DESC LIMIT ?`,
  ),
  acknowledge: db.prepare(
    "UPDATE attention_groups SET acknowledged_at = coalesce(acknowledged_at, ?) WHERE id = ? AND last_seen >= ?",
  ),
  formats: db.prepare("SELECT source, grant_id, format FROM attention_formats WHERE agent_id = ?"),
  format: db.prepare("SELECT format FROM attention_formats WHERE agent_id = ? AND source = ? AND grant_id = ?"),
  setFormat: db.prepare(
    `INSERT INTO attention_formats (agent_id, system, source, grant_id, format) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (agent_id, source) DO UPDATE SET grant_id = excluded.grant_id, format = excluded.format`,
  ),
  removeFormat: db.prepare("DELETE FROM attention_formats WHERE agent_id = ? AND source = ?"),
  notifications: db.prepare("SELECT enabled, last_sent FROM attention_notifications WHERE system = ?"),
  setNotifications: db.prepare(
    `INSERT INTO attention_notifications (system, enabled) VALUES (?, ?)
     ON CONFLICT (system) DO UPDATE SET enabled = excluded.enabled`,
  ),
  reserve: db.prepare("UPDATE attention_notifications SET last_sent = ? WHERE system = ?"),
  capGroups: db.prepare("DELETE FROM attention_groups WHERE id <= (SELECT id FROM attention_groups ORDER BY id DESC LIMIT 1 OFFSET ?)"),
  capPositions: db.prepare("DELETE FROM attention_positions WHERE id <= (SELECT id FROM attention_positions ORDER BY id DESC LIMIT 1 OFFSET ?)"),
  expireGroups: db.prepare("DELETE FROM attention_groups WHERE id IN (SELECT id FROM attention_groups WHERE last_seen < ? LIMIT ?)"),
  expirePositions: db.prepare("DELETE FROM attention_positions WHERE id IN (SELECT id FROM attention_positions WHERE received_at < ? LIMIT ?)"),
  deleteSystem: ["attention_groups", "attention_positions", "attention_formats", "attention_notifications"].map(
    (table) => db.prepare(`DELETE FROM ${table} WHERE system = ?`),
  ),
};

const JOURNAL_RULES = ["journal-emergency", "journal-alert", "journal-critical"];

function dockerLevel(message, format) {
  const text = message.trim();
  if (format === "json") {
    if (text[0] !== "{") return null;
    try {
      const object = JSON.parse(text);
      return Object.hasOwn(object, "level") && typeof object.level === "string" ? object.level.toLowerCase() : null;
    } catch {
      return null;
    }
  }
  // Parse the whole logfmt line, including quoted values. Never infer a
  // level from text embedded inside another field or from a malformed line.
  const field = /([A-Za-z_][A-Za-z0-9_.-]*)=("(?:[^"\\\r\n]|\\[^\r\n])*"|[^\s"=]*)(?:[ \t]+|$)/y;
  let level = null;
  while (field.lastIndex < text.length) {
    const parsed = field.exec(text);
    if (!parsed) return null;
    if (parsed[1] === "level") {
      if (level !== null) return null;
      const value = parsed[2];
      level = (value[0] === '"' ? value.slice(1, -1) : value).toLowerCase();
    }
  }
  return level;
}

function attentionRule(source, record, format) {
  if (source.startsWith("journal:")) {
    const expectedStream = source.endsWith("/kernel") ? "kernel" : "journal";
    return record.stream === expectedStream ? JOURNAL_RULES[record.meta?.priority] : null;
  }
  if (!format || record.truncated || !["stdout", "stderr", "tty"].includes(record.stream)) return null;
  const level = dockerLevel(record.message, format);
  if (level === "fatal") return "docker-fatal";
  if (level === "critical") return "docker-critical";
  return null;
}

function recordAttention(row, a, record, seq, state) {
  const rule = attentionRule(a.source, record, state.format);
  if (!rule) return;
  // Native identity only. Text, severity and millisecond timestamps are not
  // identities; independent repeated occurrences must all count.
  if (record.position) {
    const position = createHash("sha256").update(record.position).digest("base64url");
    if (!attention.position.run(a.agentId, row.system, a.source, position, a.now).changes) return;
    state.addedPosition = true;
  }
  const code = rule.startsWith("journal-") ? record.meta?.messageId ?? "" : "";
  const existing = attention.episode.get(a.agentId, a.source, rule, code);
  if (existing && a.now - existing.last_seen < ATTENTION_QUIET_MS) {
    attention.repeat.run(a.now, seq, existing.id);
    return;
  }
  state.openedGroup = true;
  const preferences = state.preferences ??= attention.notifications.get(row.system) ?? { enabled: 0, last_sent: null };
  const historical = !record.position || record.historical || a.gap === "cursor" || a.gap === "reset" || record.time === null ||
    Math.abs(a.now - record.time) > ATTENTION_FRESH_MS;
  const notification = !preferences.enabled ? "off"
    : !a.allowSystemAlerts ? "system-disabled"
    : historical ? "historical"
    : preferences.last_sent !== null && a.now - preferences.last_sent < ATTENTION_QUIET_MS ? "rate-limited"
    : "attempted";
  const { lastInsertRowid: id } = attention.open.run(
    a.agentId, row.system, a.source, row.name, rule, code, a.now, a.now, seq, seq, notification,
  );
  if (notification === "attempted") {
    attention.reserve.run(a.now, row.system);
    preferences.last_sent = a.now;
    state.notification = { id, system: row.system, rule };
  }
}

const ops = {
  createAccess(a) {
    return transaction(() => {
      const row = statements.accessOfSource.get(a.agentId, a.source);
      if (row && ["pending", "approved-session", "approved-reusable"].includes(accessState(row, a.now))) return { status: "conflict" };
      if (statements.pendingOfAgent.get(a.now, a.agentId).count >= 5 ||
          statements.pendingAccess.get(a.now).count >= 100 ||
          (!row && statements.accessCount.get().count >= 10_000)) return { status: "limit" };
      const expiresAt = a.now + ACCESS_REQUEST_MS;
      statements.putAccess.run(a.agentId, a.system, a.source, a.request, a.destination, a.codeHash, expiresAt, a.now);
      return { status: "created", expiresAt };
    });
  },

  readAccess(a) {
    const row = statements.accessByCode.get(a.codeHash, a.agentId);
    return row ? { ...accessStatus(row, a.now), request: row.request_id, system: row.system } : null;
  },

  decideAccess(a) {
    return transaction(() => {
      const row = statements.accessByCode.get(a.codeHash, a.agentId);
      if (!row || row.request_id !== a.request || row.expires_at <= a.now) return null;
      const until = a.decision === "session" ? a.now + a.durationMs : null;
      const state = a.decision === "deny" ? "denied" : `approved-${a.decision}`;
      statements.decideAccess.run(state, until, a.now, a.agentId, row.source);
      return { until, now: a.now };
    });
  },

  listAccess(a) {
    return a.agentIds.flatMap((agentId) => statements.accessOfAgent.all(agentId).map((row) => ({
      agentId, ...accessStatus(row, a.now),
    })));
  },

  reusableAccess(a) {
    const row = statements.accessOfSource.get(a.agentId, a.source);
    return row?.state === "approved-reusable" && row.activated === 1 &&
      row.destination === a.destination && row.request_id === a.approval ? row.request_id : null;
  },

  /** Starts a session unless the source already has an active one. */
  startSession(a) {
    return transaction(() => {
      if (a.reviewed) {
        const grant = ops.reusableAccess({ ...a, approval: a.grant });
        if (!grant) return { conflict: false, session: null };
      }
      statements.expirePastDeadline.run(a.agentId, a.now);
      const active = statements.activeFor.get(a.agentId, a.source, a.now);
      if (active) return { conflict: true, session: session(active) };
      const until = a.durationMs == null ? null : a.now + a.durationMs;
      const leaseUntil = until == null ? a.now + LEASE_MS : Math.min(until, a.now + LEASE_MS);
      statements.insertSession.run(a.id, a.agentId, a.system, a.source, a.name, a.grant, a.mode, a.now, until, leaseUntil);
      return { conflict: false, session: session(statements.activeFor.get(a.agentId, a.source, a.now)) };
    });
  },

  /** Ends the source's active session; returns whether there was one. */
  endSession(a) {
    return transaction(() => {
      statements.expirePastDeadline.run(a.agentId, a.now);
      const active = statements.activeFor.get(a.agentId, a.source, a.now);
      if (!active) return { ended: false };
      statements.endSession.run(a.now, a.reason, 0, null, active.id);
      return { ended: true };
    });
  },

  /**
   * Agent sync: ends sessions whose host grant changed or was withdrawn,
   * stops Always sessions whose container was replaced or went missing,
   * confirms stops that the agent is no longer running, renews 60 s leases
   * on remaining active sessions, and records any disconnect gap if a lease
   * had lapsed before this sync.
   */
  syncSessions(a) {
    return transaction(() => {
      statements.expirePastDeadline.run(a.agentId, a.now);
      const sources = new Map((a.sources ?? []).map((s) => [s.id, s]));
      const grants = new Map(a.grants);
      const reported = a.captures ? new Map(a.captures.map((c) => [c.session, c])) : null;
      const reviewed = new Map();
      const ready = [];
      const revoked = [];
      if (a.sources) {
        for (const row of statements.accessOfAgent.all(a.agentId)) {
          const state = accessState(row, a.now);
          if (state !== "approved-session" && state !== "approved-reusable") continue;
          const source = sources.get(row.source);
          const matches = source?.access === "list" && source.approval === row.request_id && a.reviewDestination === row.destination;
          if (!matches) {
            if (row.activated) {
              statements.decideAccess.run("revoked", row.until, a.now, a.agentId, row.source);
              revoked.push({ system: row.system, source: row.source, destination: row.destination, request: row.request_id });
            }
            continue;
          }
          grants.set(row.source, row.request_id);
          reviewed.set(row.source, state);
          if (row.activated || source.state === "missing" || source.state === "unknown") continue;
          if (state === "approved-reusable") statements.activateAccess.run(a.agentId, row.source);
          else ready.push({ row, source });
        }
      }
      for (const { source, grant_id: grant } of attention.formats.all(a.agentId)) {
        if (grants.get(source) !== grant) attention.removeFormat.run(a.agentId, source);
      }

      for (const ended of statements.unconfirmedOfAgent.all(a.agentId)) {
        if (!reported || !reported.has(ended.id)) {
          statements.confirmStop.run(ended.id);
        }
      }

      const active = [];
      for (const row of statements.activeOfAgent.all(a.agentId, a.now)) {
        const synced = sources.get(row.source);
        const missingOrGone = !synced || synced.state === "missing";
        if (row.mode === "always" && missingOrGone) {
          let replacement = null;
          if (row.source.startsWith("docker:")) {
            replacement = synced?.replacedBy ?? null;
            if (!replacement) {
              for (const candidate of sources.values()) {
                if (
                  candidate.id.startsWith("docker:") && candidate.id !== row.source &&
                  candidate.name === row.name && candidate.state !== "missing"
                ) {
                  replacement = candidate.id;
                  break;
                }
              }
            }
          }
          const reason = replacement ? "replaced" : grants.get(row.source) === row.grant_id ? "missing" : "revoked";
          const stillRunning = reported && reported.has(row.id);
          statements.endSession.run(a.now, reason, stillRunning ? 0 : 1, replacement, row.id);
          continue;
        }
        if (grants.get(row.source) !== row.grant_id ||
            (row.mode === "always" && synced?.access !== "capture" && reviewed.get(row.source) !== "approved-reusable")) {
          const stillRunning = reported && reported.has(row.id);
          statements.endSession.run(a.now, "revoked", stillRunning ? 0 : 1, null, row.id);
          continue;
        }
        if (row.lease_until > 0 && row.lease_until < a.now) {
          statements.insertGap.run(row.system, a.agentId, row.source, row.id, row.lease_until, a.now, "lease");
        }
        const leaseUntil = row.until == null ? a.now + LEASE_MS : Math.min(row.until, a.now + LEASE_MS);
        const capture = reported ? reported.get(row.id) : undefined;
        const nextApplied = reported ? (capture?.state ?? null) : row.applied;
        const nextReason = reported ? (capture?.reason ?? null) : row.applied_reason;
        statements.renewLease.run(leaseUntil, nextApplied, nextReason, row.id);
        row.lease_until = leaseUntil;
        row.applied = nextApplied;
        row.applied_reason = nextReason;
        active.push(session(row));
      }
      for (const { row, source } of ready) {
        if (statements.activeFor.get(a.agentId, row.source, a.now)) continue;
        statements.insertSession.run(row.request_id, a.agentId, row.system, row.source, source.name, row.request_id,
          "debug", a.now, row.until, Math.min(row.until, a.now + LEASE_MS));
        statements.activateAccess.run(a.agentId, row.source);
        active.push(session(statements.activeFor.get(a.agentId, row.source, a.now)));
      }
      return { sessions: active, revoked };
    });
  },

  activeSessions(a) {
    const rows = [];
    for (const agentId of a.agentIds) {
      statements.expirePastDeadline.run(agentId, a.now);
      rows.push(...statements.activeOfAgent.all(agentId, a.now));
    }
    return rows.map(session);
  },

  catalogOverlay(a) {
    const floor = a.now - a.maxAgeMs;
    const active = [];
    const latest = [];
    const gaps = [];
    const stats = [];
    const retained = [];
    for (const { agentId, system } of a.agents) {
      statements.expirePastDeadline.run(agentId, a.now);
      active.push(...statements.activeOfAgent.all(agentId, a.now).map(session));
      latest.push(...statements.latestOfAgent.all(agentId).map(session));
      gaps.push(
        ...statements.gapsOfSystem.all(system, floor).map((g) => ({
          system,
          source: g.source,
          session: g.session,
          from: g.from_at,
          to: g.to_at,
          reason: g.reason,
        })),
      );
      stats.push(
        ...statements.droppedOfSystem.all(system, floor).map((d) => ({
          system,
          source: d.source,
          dropped: Number(d.dropped),
          lastBatchAt: d.last_batch_at ?? null,
        })),
      );
      retained.push(
        ...statements.retained.all(system, floor).map((r) => ({
          system,
          source: r.source,
          name: r.name,
          entries: r.entries,
          oldest: r.oldest,
          newest: r.newest,
        })),
      );
    }
    return { active, latest, gaps, stats, retained };
  },

  /**
   * Commits one batch: a batch ID already seen for this agent is
   * acknowledged without storing it again; otherwise the session must still
   * be active for this agent and source.
   */
  ingest(a) {
    return transaction(() => {
      if (statements.batch.get(a.agentId, a.batch)) return { status: "duplicate", accepted: 0 };
      const row = statements.sessionById.get(a.session, a.agentId, a.source, a.now);
      if (!row) return { status: "inactive", accepted: 0 };
      if (row.lease_until > 0 && row.lease_until < a.now) return { status: "inactive", accepted: 0 };
      const gap = typeof a.gap === "string" ? a.gap : a.gap === true ? "cursor" : null;
      statements.insertBatch.run(a.agentId, a.batch, a.session, a.now, a.records.length, a.dropped, gap);
      if (gap) {
        statements.insertGap.run(row.system, a.agentId, a.source, a.session, a.now, a.now, gap);
      }
      const triage = {
        format: a.source.startsWith("docker:") ? attention.format.get(a.agentId, a.source, row.grant_id)?.format : null,
      };
      for (const r of a.records) {
        const inserted = statements.insertRecord.run(
          row.system,
          a.agentId,
          a.source,
          a.session,
          a.now,
          r.time,
          r.stream,
          r.severity,
          r.message,
          r.truncated ? 1 : 0,
          r.bytes,
          r.meta ? JSON.stringify(r.meta) : null,
        );
        recordAttention(row, a, r, Number(inserted.lastInsertRowid), triage);
      }
      if (triage.openedGroup) attention.capGroups.run(MAX_ATTENTION_GROUPS);
      if (triage.addedPosition) attention.capPositions.run(MAX_ATTENTION_POSITIONS);
      let notification;
      if (triage.notification) {
        const { id, system, rule } = triage.notification;
        notification = { system, rule, count: attention.count.get(id).occurrences };
      }
      return { status: "accepted", accepted: a.records.length, notification };
    });
  },

  attentionSummary(a) {
    return attention.summary.get(a.now - a.maxAgeMs);
  },

  attentionList(a) {
    const floor = a.now - a.maxAgeMs;
    const rows = attention.list.all(floor, floor, a.acknowledged ? 1 : 0, floor, a.before ?? Number.MAX_SAFE_INTEGER, a.limit + 1);
    const more = rows.length > a.limit;
    if (more) rows.pop();
    return {
      groups: rows.map((g) => ({
        id: g.id,
        system: g.system,
        source: g.source,
        sourceName: g.name,
        rule: g.rule,
        code: g.code || null,
        firstSeen: g.first_seen,
        lastSeen: g.last_seen,
        count: g.occurrences,
        evidence: g.newest_evidence ?? g.oldest_evidence ?? null,
        acknowledgedAt: g.acknowledged_at,
        notification: g.notification,
      })),
      older: more ? rows.at(-1).id : null,
    };
  },

  acknowledgeAttention(a) {
    return Boolean(attention.acknowledge.run(a.now, a.id, a.now - a.maxAgeMs).changes);
  },

  attentionSettings(a) {
    return {
      notifications: attention.notifications.get(a.system)?.enabled === 1,
      formats: attention.formats.all(a.agentId).map(({ source, grant_id, format }) => ({ source, grant: grant_id, format })),
    };
  },

  setAttentionNotifications(a) {
    attention.setNotifications.run(a.system, a.enabled ? 1 : 0);
  },

  setAttentionFormat(a) {
    if (a.format === "off") attention.removeFormat.run(a.agentId, a.source);
    else attention.setFormat.run(a.agentId, a.system, a.source, a.grant, a.format);
  },

  /**
   * One page of a system's entries, newest first, keyset-paged by server
   * sequence. Text/severity/stream filters examine at most `scanLimit` rows
   * per request; a page that stops there reports `partial` with a cursor to
   * continue rather than claiming there are no more matches.
   */
  query(a) {
    const floor = Math.max(a.from ?? 0, a.now - a.maxAgeMs);
    const where = ["system = ?", "received_at >= ?"];
    const params = [a.system, floor];
    if (a.to != null) {
      where.push("received_at <= ?");
      params.push(a.to);
    }
    if (a.source) {
      where.push("source = ?");
      params.push(a.source);
    }
    if (a.before != null) {
      where.push("seq < ?");
      params.push(a.before);
    }
    if (a.after != null) {
      where.push("seq > ?");
      params.push(a.after);
    }
    const order = a.after != null ? "ASC" : "DESC";
    const window = `SELECT ${ENTRY_COLUMNS} FROM records WHERE ${where.join(" AND ")} ORDER BY seq ${order} LIMIT ${a.scanLimit}`;
    const filters = [];
    const filterParams = [];
    if (a.severities?.length) {
      filters.push(`severity IN (${a.severities.map(() => "?").join(", ")})`);
      filterParams.push(...a.severities);
    }
    if (a.streams?.length) {
      filters.push(`stream IN (${a.streams.map(() => "?").join(", ")})`);
      filterParams.push(...a.streams);
    }
    if (a.text) {
      // Literal and case-insensitive (ASCII): no LIKE wildcards, no patterns.
      filters.push("instr(lower(message), ?) > 0");
      filterParams.push(a.text.toLowerCase());
    }
    const rows = db
      .prepare(`SELECT * FROM (${window}) ${filters.length ? `WHERE ${filters.join(" AND ")}` : ""} ORDER BY seq ${order} LIMIT ?`)
      .all(...params, ...filterParams, a.limit + 1);
    const entries = [];
    let bytes = 0;
    let more = rows.length > a.limit;
    for (const row of rows.slice(0, a.limit)) {
      if (entries.length && bytes + row.bytes > a.maxBytes) {
        more = true;
        break;
      }
      bytes += row.bytes;
      entries.push(entry(row));
    }
    let partial = false;
    let cursor = more ? entries.at(-1).seq : null;
    if (!more && filters.length) {
      const scanned = db.prepare(`SELECT count(*) AS n, min(seq) AS low, max(seq) AS high FROM (${window})`).get(...params);
      if (scanned.n >= a.scanLimit) {
        partial = true;
        cursor = order === "DESC" ? scanned.low : scanned.high;
      }
    }
    if (order === "ASC") entries.reverse();
    return {
      entries,
      // Pass as `before` for older entries (or as `after` when following).
      older: order === "DESC" ? cursor : null,
      newer: order === "ASC" ? cursor : null,
      partial,
      newest: statements.newest.get(a.system).seq ?? 0,
    };
  },

  /** Entries around one entry from the same source, without text or severity filters. */
  context(a) {
    const floor = a.now - a.maxAgeMs;
    const focus = statements.record.get(a.system, a.around, floor);
    if (!focus) return { entries: [], focus: null };
    const older = statements.contextOlder.all(a.system, focus.source, focus.agent_id, focus.seq, floor, a.count);
    const newer = statements.contextNewer.all(a.system, focus.source, focus.agent_id, focus.seq, floor, a.count).reverse();
    return { entries: [...newer, focus, ...older].map(entry), focus: focus.seq };
  },

  retained(a) {
    const floor = a.now - a.maxAgeMs;
    const drops = new Map(
      statements.droppedOfSystem.all(a.system, floor).map((d) => [d.source, { dropped: Number(d.dropped), lastBatchAt: d.last_batch_at ?? null }]),
    );
    const gapsBySource = new Map();
    for (const g of statements.gapsOfSystem.all(a.system, floor)) {
      const list = gapsBySource.get(g.source) ?? [];
      list.push({ session: g.session, from: g.from_at, to: g.to_at, reason: g.reason });
      gapsBySource.set(g.source, list);
    }
    return statements.retained.all(a.system, floor).map((row) => ({
      source: row.source,
      name: row.name,
      entries: row.entries,
      oldest: row.oldest,
      newest: row.newest,
      dropped: drops.get(row.source)?.dropped ?? 0,
      lastBatchAt: drops.get(row.source)?.lastBatchAt ?? row.newest,
      gaps: gapsBySource.get(row.source) ?? [],
    }));
  },

  /** Deletes up to `limit` rows older than the age cap per table; call again while `more`. */
  cleanup(a) {
    const cutoff = a.now - a.maxAgeMs;
    return transaction(() => {
      const records = Number(statements.expireRecords.run(cutoff, a.limit).changes);
      const batches = Number(statements.expireBatches.run(cutoff, a.limit).changes);
      const sessions = Number(statements.expireSessions.run(cutoff, cutoff).changes);
      statements.expireGaps.run(cutoff);
      const access = Number(statements.expireAccess.run(a.now - ACCESS_RETENTION_MS, a.limit).changes);
      const groups = Number(attention.expireGroups.run(cutoff, a.limit).changes);
      const positions = Number(attention.expirePositions.run(cutoff, a.limit).changes);
      return { records, batches, sessions, more: [records, batches, access, groups, positions].includes(a.limit) };
    });
  },

  deleteSystem(a) {
    return transaction(() => {
      const records = Number(statements.deleteRecords.run(a.system).changes);
      statements.deleteBatches.run(a.system);
      statements.deleteSessions.run(a.system);
      statements.deleteGaps.run(a.system);
      statements.deleteAccessOfSystem.run(a.system);
      for (const remove of attention.deleteSystem) remove.run(a.system);
      return { records };
    });
  },

  close() {
    db.close();
    return null;
  },
};

parentPort.on("message", ({ id, op, args }) => {
  try {
    parentPort.postMessage({ id, result: ops[op](args) });
  } catch (error) {
    parentPort.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
  }
});
