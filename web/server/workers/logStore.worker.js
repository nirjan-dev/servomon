// Log store worker: owns the SQLite log database so synchronous node:sqlite
// work never runs on Nitro's event loop. Loaded as source text and started
// with `new Worker(source, { eval: true })` (see server/utils/logStore.ts), so
// it is a self-contained CommonJS script: no imports from the app bundle.
//
// Protocol: the main thread posts { id, op, args }; every op is synchronous
// and short, and the reply is { id, result } or { id, error }. The caller
// passes `now` with every request: the server has one clock.
"use strict";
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
    until INTEGER NOT NULL,
    ended_at INTEGER,
    end_reason TEXT,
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
  PRAGMA user_version = 1;
`);
try {
  db.exec("ALTER TABLE batches ADD COLUMN gap TEXT");
} catch {
  // already present
}
try {
  db.exec("ALTER TABLE records ADD COLUMN meta TEXT");
} catch {
  // already present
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

const ACTIVE = "ended_at IS NULL AND until > ?";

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
    until: row.until,
    applied: row.applied ?? "pending",
    reason: row.applied_reason ?? null,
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
  insertSession: db.prepare(
    `INSERT INTO sessions (id, agent_id, system, source, name, grant_id, mode, started_at, until)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ),
  endSession: db.prepare("UPDATE sessions SET ended_at = ?, end_reason = ? WHERE id = ?"),
  applied: db.prepare("UPDATE sessions SET applied = ?, applied_reason = ? WHERE id = ?"),
  batch: db.prepare("SELECT 1 FROM batches WHERE agent_id = ? AND id = ?"),
  insertBatch: db.prepare(
    "INSERT INTO batches (agent_id, id, session, received_at, records, dropped, gap) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ),
  sessionById: db.prepare(`SELECT * FROM sessions WHERE id = ? AND agent_id = ? AND source = ? AND ${ACTIVE}`),
  insertRecord: db.prepare(
    `INSERT INTO records (system, agent_id, source, session, received_at, source_time, stream, severity, message, truncated, bytes, meta)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ),
  newest: db.prepare("SELECT max(seq) AS seq FROM records WHERE system = ?"),
  record: db.prepare(`SELECT ${ENTRY_COLUMNS} FROM records WHERE system = ? AND seq = ? AND received_at >= ?`),
  contextOlder: db.prepare(
    `SELECT ${ENTRY_COLUMNS} FROM records WHERE system = ? AND source = ? AND seq < ? AND received_at >= ? ORDER BY seq DESC LIMIT ?`,
  ),
  contextNewer: db.prepare(
    `SELECT ${ENTRY_COLUMNS} FROM records WHERE system = ? AND source = ? AND seq > ? AND received_at >= ? ORDER BY seq ASC LIMIT ?`,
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
  expireSessions: db.prepare("DELETE FROM sessions WHERE coalesce(ended_at, until) < ?"),
  deleteRecords: db.prepare("DELETE FROM records WHERE system = ?"),
  deleteBatches: db.prepare("DELETE FROM batches WHERE session IN (SELECT id FROM sessions WHERE system = ?)"),
  deleteSessions: db.prepare("DELETE FROM sessions WHERE system = ?"),
};

const ops = {
  /** Starts a session unless the source already has an active one. */
  startSession(a) {
    return transaction(() => {
      const active = statements.activeFor.get(a.agentId, a.source, a.now);
      if (active) return { conflict: true, session: session(active) };
      statements.insertSession.run(a.id, a.agentId, a.system, a.source, a.name, a.grant, a.mode, a.now, a.now + a.durationMs);
      return { conflict: false, session: session(statements.activeFor.get(a.agentId, a.source, a.now)) };
    });
  },

  /** Ends the source's active session; returns whether there was one. */
  endSession(a) {
    return transaction(() => {
      const active = statements.activeFor.get(a.agentId, a.source, a.now);
      if (!active) return { ended: false };
      statements.endSession.run(a.now, a.reason, active.id);
      return { ended: true };
    });
  },

  /**
   * Agent sync: ends sessions whose host grant changed or was withdrawn,
   * records what the agent reports it applied, and returns the sessions
   * still active.
   */
  syncSessions(a) {
    return transaction(() => {
      const grants = new Map(a.grants);
      const reported = a.captures ? new Map(a.captures.map((c) => [c.session, c])) : null;
      const active = [];
      for (const row of statements.activeOfAgent.all(a.agentId, a.now)) {
        if (grants.get(row.source) !== row.grant_id) {
          statements.endSession.run(a.now, "revoked", row.id);
          continue;
        }
        if (reported) {
          const capture = reported.get(row.id);
          statements.applied.run(capture?.state ?? null, capture?.reason ?? null, row.id);
          row.applied = capture?.state ?? null;
          row.applied_reason = capture?.reason ?? null;
        }
        active.push(session(row));
      }
      return active;
    });
  },

  activeSessions(a) {
    const rows = [];
    for (const agentId of a.agentIds) rows.push(...statements.activeOfAgent.all(agentId, a.now));
    return rows.map(session);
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
      statements.insertBatch.run(a.agentId, a.batch, a.session, a.now, a.records.length, a.dropped, a.gap ?? null);
      for (const r of a.records) {
        statements.insertRecord.run(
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
      }
      return { status: "accepted", accepted: a.records.length };
    });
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
    const older = statements.contextOlder.all(a.system, focus.source, focus.seq, floor, a.count);
    const newer = statements.contextNewer.all(a.system, focus.source, focus.seq, floor, a.count).reverse();
    return { entries: [...newer, focus, ...older].map(entry), focus: focus.seq };
  },

  retained(a) {
    return statements.retained.all(a.system, a.now - a.maxAgeMs).map((row) => ({
      source: row.source,
      name: row.name,
      entries: row.entries,
      oldest: row.oldest,
      newest: row.newest,
    }));
  },

  /** Deletes up to `limit` rows older than the age cap per table; call again while `more`. */
  cleanup(a) {
    const cutoff = a.now - a.maxAgeMs;
    return transaction(() => {
      const records = Number(statements.expireRecords.run(cutoff, a.limit).changes);
      const batches = Number(statements.expireBatches.run(cutoff, a.limit).changes);
      const sessions = Number(statements.expireSessions.run(cutoff).changes);
      return { records, batches, sessions, more: records === a.limit || batches === a.limit };
    });
  },

  deleteSystem(a) {
    return transaction(() => {
      const records = Number(statements.deleteRecords.run(a.system).changes);
      statements.deleteBatches.run(a.system);
      statements.deleteSessions.run(a.system);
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
