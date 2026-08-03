import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { AncpError } from "../kernel/errors.ts";

/**
 * Durable state for the control plane: agent profiles, per-agent memory,
 * the agent-to-agent mailbox, and the invocation audit log.
 *
 * SQLite rather than a service: the control plane must boot with zero
 * infrastructure, survive process restarts, and be inspectable with `sqlite3`
 * when an agent misbehaves at 3am. WAL keeps concurrent readers (an MCP server,
 * an HTTP surface, and a CLI at once) from blocking each other.
 *
 * This is deliberately *not* Smithers' run store. Run/workflow state belongs to
 * Smithers and is read through it; this file owns only what Smithers has no
 * concept of -- agent identity and peer messaging.
 */

type SqliteStatement = {
  all: (...params: unknown[]) => unknown[];
  get: (...params: unknown[]) => unknown;
  run: (...params: unknown[]) => unknown;
};

type SqliteDatabase = {
  run: (sql: string, ...params: unknown[]) => unknown;
  query: (sql: string) => SqliteStatement;
  prepare: (sql: string) => SqliteStatement;
  close: () => void;
  transaction: <T extends (...args: never[]) => unknown>(fn: T) => T;
};

export type Profile = {
  id: string;
  display: string;
  goals: string[];
  preferences: Record<string, unknown>;
  skills: string[];
  namespace: string;
  tier: "read" | "write" | "admin";
  createdAt: number;
  updatedAt: number;
};

export type MemoryRecord = {
  namespace: string;
  key: string;
  value: unknown;
  tags: string[];
  expiresAt: number | null;
  createdAt: number;
  updatedAt: number;
};

export type Message = {
  id: string;
  threadId: string;
  sender: string;
  recipient: string;
  kind: string;
  body: unknown;
  createdAt: number;
  ackedAt: number | null;
};

export type InvocationRecord = {
  traceId: string;
  action: string;
  actor: string;
  tier: string;
  sideEffect: boolean;
  durationMs: number;
  ok: boolean;
  errorCode: string | null;
  inputDigest: string;
  inputBytes: number;
  at: number;
};

const MIGRATIONS: ReadonlyArray<{ version: number; sql: string }> = [
  {
    version: 1,
    sql: `
      CREATE TABLE IF NOT EXISTS profiles (
        id           TEXT PRIMARY KEY,
        display      TEXT NOT NULL,
        goals        TEXT NOT NULL DEFAULT '[]',
        preferences  TEXT NOT NULL DEFAULT '{}',
        skills       TEXT NOT NULL DEFAULT '[]',
        namespace    TEXT NOT NULL,
        tier         TEXT NOT NULL DEFAULT 'read',
        created_at   INTEGER NOT NULL,
        updated_at   INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS memory (
        namespace   TEXT NOT NULL,
        key         TEXT NOT NULL,
        value       TEXT NOT NULL,
        tags        TEXT NOT NULL DEFAULT '[]',
        expires_at  INTEGER,
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL,
        PRIMARY KEY (namespace, key)
      );
      CREATE INDEX IF NOT EXISTS memory_ns_updated ON memory (namespace, updated_at DESC);
      CREATE INDEX IF NOT EXISTS memory_expiry ON memory (expires_at);

      CREATE TABLE IF NOT EXISTS messages (
        id          TEXT PRIMARY KEY,
        thread_id   TEXT NOT NULL,
        sender      TEXT NOT NULL,
        recipient   TEXT NOT NULL,
        kind        TEXT NOT NULL,
        body        TEXT NOT NULL,
        created_at  INTEGER NOT NULL,
        acked_at    INTEGER
      );
      CREATE INDEX IF NOT EXISTS messages_inbox ON messages (recipient, acked_at, created_at);
      CREATE INDEX IF NOT EXISTS messages_thread ON messages (thread_id, created_at);

      CREATE TABLE IF NOT EXISTS audit (
        seq          INTEGER PRIMARY KEY AUTOINCREMENT,
        trace_id     TEXT NOT NULL,
        action       TEXT NOT NULL,
        actor        TEXT NOT NULL,
        tier         TEXT NOT NULL,
        side_effect  INTEGER NOT NULL,
        duration_ms  INTEGER NOT NULL,
        ok           INTEGER NOT NULL,
        error_code   TEXT,
        input_digest TEXT NOT NULL,
        input_bytes  INTEGER NOT NULL,
        at           INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS audit_at ON audit (at DESC);
      CREATE INDEX IF NOT EXISTS audit_trace ON audit (trace_id);
    `,
  },
];

export class AncpStore {
  private readonly db: SqliteDatabase;
  readonly path: string;

  private constructor(db: SqliteDatabase, path: string) {
    this.db = db;
    this.path = path;
  }

  static async open(path: string): Promise<AncpStore> {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    const { Database } = await importSqlite();
    const db = new Database(path, { create: true });
    if (path !== ":memory:") db.run("PRAGMA journal_mode = WAL");
    db.run("PRAGMA foreign_keys = ON");
    db.run("PRAGMA busy_timeout = 5000");
    const store = new AncpStore(db, path);
    store.migrate();
    return store;
  }

  private migrate(): void {
    this.db.run(
      "CREATE TABLE IF NOT EXISTS migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)",
    );
    const applied = new Set(
      (this.db.query("SELECT version FROM migrations").all() as Array<{ version: number }>).map(
        (row) => row.version,
      ),
    );
    for (const migration of MIGRATIONS) {
      if (applied.has(migration.version)) continue;
      this.db.run(migration.sql);
      this.db.query("INSERT INTO migrations (version, applied_at) VALUES (?, ?)").run(
        migration.version,
        Date.now(),
      );
    }
  }

  close(): void {
    this.db.close();
  }

  // ---------------------------------------------------------------- profiles

  upsertProfile(profile: Omit<Profile, "createdAt" | "updatedAt">, now: number): Profile {
    const existing = this.getProfile(profile.id);
    const createdAt = existing?.createdAt ?? now;
    this.db
      .query(
        `INSERT INTO profiles (id, display, goals, preferences, skills, namespace, tier, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           display = excluded.display,
           goals = excluded.goals,
           preferences = excluded.preferences,
           skills = excluded.skills,
           namespace = excluded.namespace,
           tier = excluded.tier,
           updated_at = excluded.updated_at`,
      )
      .run(
        profile.id,
        profile.display,
        JSON.stringify(profile.goals),
        JSON.stringify(profile.preferences),
        JSON.stringify(profile.skills),
        profile.namespace,
        profile.tier,
        createdAt,
        now,
      );
    return { ...profile, createdAt, updatedAt: now };
  }

  getProfile(id: string): Profile | null {
    const row = this.db.query("SELECT * FROM profiles WHERE id = ?").get(id);
    return row ? rowToProfile(row as ProfileRow) : null;
  }

  listProfiles(): Profile[] {
    return (this.db.query("SELECT * FROM profiles ORDER BY id").all() as ProfileRow[]).map(
      rowToProfile,
    );
  }

  removeProfile(id: string): boolean {
    const before = this.countProfiles();
    this.db.query("DELETE FROM profiles WHERE id = ?").run(id);
    return this.countProfiles() < before;
  }

  countProfiles(): number {
    const row = this.db.query("SELECT COUNT(*) AS n FROM profiles").get() as { n: number };
    return row.n;
  }

  // ------------------------------------------------------------------ memory

  putMemory(record: Omit<MemoryRecord, "createdAt" | "updatedAt">, now: number): MemoryRecord {
    const existing = this.getMemory(record.namespace, record.key, now);
    const createdAt = existing?.createdAt ?? now;
    this.db
      .query(
        `INSERT INTO memory (namespace, key, value, tags, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(namespace, key) DO UPDATE SET
           value = excluded.value,
           tags = excluded.tags,
           expires_at = excluded.expires_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        record.namespace,
        record.key,
        JSON.stringify(record.value ?? null),
        JSON.stringify(record.tags),
        record.expiresAt,
        createdAt,
        now,
      );
    return { ...record, createdAt, updatedAt: now };
  }

  getMemory(namespace: string, key: string, now: number): MemoryRecord | null {
    const row = this.db
      .query(
        "SELECT * FROM memory WHERE namespace = ? AND key = ? AND (expires_at IS NULL OR expires_at > ?)",
      )
      .get(namespace, key, now);
    return row ? rowToMemory(row as MemoryRow) : null;
  }

  /**
   * Namespace is matched by exact value or `<namespace>/` prefix, so an agent
   * that owns `agent/planner` transparently owns `agent/planner/scratch` too.
   */
  searchMemory(
    options: {
      namespace: string;
      query?: string;
      tag?: string;
      limit: number;
    },
    now: number,
  ): MemoryRecord[] {
    const clauses = [
      "(namespace = ? OR namespace LIKE ? ESCAPE '\\')",
      "(expires_at IS NULL OR expires_at > ?)",
    ];
    const params: unknown[] = [
      options.namespace,
      `${escapeLike(options.namespace)}/%`,
      now,
    ];
    if (options.query) {
      clauses.push("(key LIKE ? ESCAPE '\\' OR value LIKE ? ESCAPE '\\')");
      const needle = `%${escapeLike(options.query)}%`;
      params.push(needle, needle);
    }
    if (options.tag) {
      clauses.push("tags LIKE ? ESCAPE '\\'");
      params.push(`%${escapeLike(JSON.stringify(options.tag))}%`);
    }
    params.push(options.limit);
    const rows = this.db
      .query(
        `SELECT * FROM memory WHERE ${clauses.join(" AND ")} ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(...params) as MemoryRow[];
    return rows.map(rowToMemory);
  }

  forgetMemory(namespace: string, key: string): boolean {
    const before = this.countMemory();
    this.db.query("DELETE FROM memory WHERE namespace = ? AND key = ?").run(namespace, key);
    return this.countMemory() < before;
  }

  countMemory(): number {
    const row = this.db.query("SELECT COUNT(*) AS n FROM memory").get() as { n: number };
    return row.n;
  }

  gcMemory(now: number): number {
    const before = this.countMemory();
    this.db.query("DELETE FROM memory WHERE expires_at IS NOT NULL AND expires_at <= ?").run(now);
    return before - this.countMemory();
  }

  listNamespaces(): Array<{ namespace: string; entries: number }> {
    return this.db
      .query(
        "SELECT namespace, COUNT(*) AS entries FROM memory GROUP BY namespace ORDER BY namespace",
      )
      .all() as Array<{ namespace: string; entries: number }>;
  }

  // --------------------------------------------------------------------- a2a

  insertMessage(message: Message): void {
    this.db
      .query(
        `INSERT INTO messages (id, thread_id, sender, recipient, kind, body, created_at, acked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        message.id,
        message.threadId,
        message.sender,
        message.recipient,
        message.kind,
        JSON.stringify(message.body ?? null),
        message.createdAt,
        message.ackedAt,
      );
  }

  inbox(options: {
    recipient: string;
    includeAcked: boolean;
    kind?: string;
    limit: number;
  }): Message[] {
    const clauses = ["recipient = ?"];
    const params: unknown[] = [options.recipient];
    if (!options.includeAcked) clauses.push("acked_at IS NULL");
    if (options.kind) {
      clauses.push("kind = ?");
      params.push(options.kind);
    }
    params.push(options.limit);
    const rows = this.db
      .query(
        `SELECT * FROM messages WHERE ${clauses.join(" AND ")} ORDER BY created_at ASC, id ASC LIMIT ?`,
      )
      .all(...params) as MessageRow[];
    return rows.map(rowToMessage);
  }

  thread(threadId: string, limit: number): Message[] {
    const rows = this.db
      .query(
        "SELECT * FROM messages WHERE thread_id = ? ORDER BY created_at ASC, id ASC LIMIT ?",
      )
      .all(threadId, limit) as MessageRow[];
    return rows.map(rowToMessage);
  }

  /** Acks only the recipient's own copies -- one agent cannot ack another's mail. */
  ackMessages(recipient: string, ids: string[], now: number): string[] {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => "?").join(", ");
    const owned = this.db
      .query(
        `SELECT id FROM messages WHERE recipient = ? AND acked_at IS NULL AND id IN (${placeholders})`,
      )
      .all(recipient, ...ids) as Array<{ id: string }>;
    if (owned.length === 0) return [];
    const ownedIds = owned.map((row) => row.id);
    this.db
      .query(
        `UPDATE messages SET acked_at = ? WHERE recipient = ? AND id IN (${ownedIds
          .map(() => "?")
          .join(", ")})`,
      )
      .run(now, recipient, ...ownedIds);
    return ownedIds;
  }

  pendingCount(recipient: string): number {
    const row = this.db
      .query("SELECT COUNT(*) AS n FROM messages WHERE recipient = ? AND acked_at IS NULL")
      .get(recipient) as { n: number };
    return row.n;
  }

  // ------------------------------------------------------------------- audit

  recordInvocation(record: InvocationRecord): void {
    this.db
      .query(
        `INSERT INTO audit (trace_id, action, actor, tier, side_effect, duration_ms, ok, error_code, input_digest, input_bytes, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.traceId,
        record.action,
        record.actor,
        record.tier,
        record.sideEffect ? 1 : 0,
        record.durationMs,
        record.ok ? 1 : 0,
        record.errorCode,
        record.inputDigest,
        record.inputBytes,
        record.at,
      );
  }

  recentInvocations(options: { limit: number; action?: string; actor?: string; okOnly?: boolean }) {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (options.action) {
      clauses.push("action = ?");
      params.push(options.action);
    }
    if (options.actor) {
      clauses.push("actor = ?");
      params.push(options.actor);
    }
    if (options.okOnly === false) clauses.push("ok = 0");
    params.push(options.limit);
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    return (
      this.db.query(`SELECT * FROM audit ${where} ORDER BY seq DESC LIMIT ?`).all(...params) as
        AuditRow[]
    ).map((row) => ({
      seq: row.seq,
      traceId: row.trace_id,
      action: row.action,
      actor: row.actor,
      tier: row.tier,
      sideEffect: row.side_effect === 1,
      durationMs: row.duration_ms,
      ok: row.ok === 1,
      errorCode: row.error_code,
      inputDigest: row.input_digest,
      inputBytes: row.input_bytes,
      at: row.at,
    }));
  }
}

// ------------------------------------------------------------------ plumbing

type ProfileRow = {
  id: string;
  display: string;
  goals: string;
  preferences: string;
  skills: string;
  namespace: string;
  tier: string;
  created_at: number;
  updated_at: number;
};

type MemoryRow = {
  namespace: string;
  key: string;
  value: string;
  tags: string;
  expires_at: number | null;
  created_at: number;
  updated_at: number;
};

type MessageRow = {
  id: string;
  thread_id: string;
  sender: string;
  recipient: string;
  kind: string;
  body: string;
  created_at: number;
  acked_at: number | null;
};

type AuditRow = {
  seq: number;
  trace_id: string;
  action: string;
  actor: string;
  tier: string;
  side_effect: number;
  duration_ms: number;
  ok: number;
  error_code: string | null;
  input_digest: string;
  input_bytes: number;
  at: number;
};

function rowToProfile(row: ProfileRow): Profile {
  return {
    id: row.id,
    display: row.display,
    goals: parseJson(row.goals, []) as string[],
    preferences: parseJson(row.preferences, {}) as Record<string, unknown>,
    skills: parseJson(row.skills, []) as string[],
    namespace: row.namespace,
    tier: row.tier as Profile["tier"],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToMemory(row: MemoryRow): MemoryRecord {
  return {
    namespace: row.namespace,
    key: row.key,
    value: parseJson(row.value, null),
    tags: parseJson(row.tags, []) as string[],
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToMessage(row: MessageRow): Message {
  return {
    id: row.id,
    threadId: row.thread_id,
    sender: row.sender,
    recipient: row.recipient,
    kind: row.kind,
    body: parseJson(row.body, null),
    createdAt: row.created_at,
    ackedAt: row.acked_at,
  };
}

function parseJson(text: string, fallback: unknown): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

/** `%` and `_` are LIKE wildcards; agent-supplied needles must not smuggle them. */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

type SqliteCtor = { Database: new (path: string, options?: unknown) => SqliteDatabase };

async function importSqlite(): Promise<SqliteCtor> {
  try {
    return (await import("bun:sqlite")) as unknown as SqliteCtor;
  } catch (cause) {
    throw new AncpError(
      "INTERNAL",
      "The control-plane store requires Bun (bun:sqlite). Run these entrypoints with `bun`, not `node`.",
      { cause: cause instanceof Error ? cause.message : String(cause) },
    );
  }
}
