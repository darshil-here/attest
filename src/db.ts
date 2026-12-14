// Two memories, not one:
//   turns  — what was said, when, in which session. Raw chat history.
//   claims — the factual claims those answers made, with validity intervals.
//            This is the ledger that makes "has it changed since then?" possible.
// Raw tool payloads never go in here; they live in traces.
//
// Two time columns on turns, on purpose:
//   created_at  UTC ISO-8601, exact instant, used for ordering.
//   local_date  YYYY-MM-DD in the user's timezone, used for "what did I ask on
//               3 November". Comparing local dates against UTC timestamps is how
//               date recall silently breaks by one day for five and a half hours
//               out of every day in IST.
import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { attributeKey, claimKey, subjectKey } from "./concepts.js";
import { localDateInTz } from "./dates.js";

/** Which conversation is being read and written, and in which timezone. */
export type SessionContext = {
  db: Database.Database;
  sessionId: string;
  timeZone: string;
};

export type Role = "user" | "assistant";

export type Turn = {
  id: number;
  sessionId: string;
  role: Role;
  content: string;
  createdAt: string;
  localDate: string;
};

export type NewTurn = Omit<Turn, "id">;

export type Claim = {
  id: number;
  sessionId: string;
  subject: string;
  attribute: string;
  /** Deterministic identity keys (v4, S12/F6) — see concepts.ts `claimKey`. */
  subjectKey: string;
  attributeKey: string;
  claimKey: string;
  value: string;
  url: string | null;
  quote: string | null;
  observedAt: string;
  localDate: string;
  validFrom: string;
  validUntil: string | null;
  supersededBy: number | null;
};

/**
 * Key columns are derived from subject+attribute inside `saveClaim`, never
 * supplied by callers — there is exactly one place identity is computed.
 */
export type NewClaim = Omit<
  Claim,
  | "id"
  | "validFrom"
  | "validUntil"
  | "supersededBy"
  | "subjectKey"
  | "attributeKey"
  | "claimKey"
> & {
  /** Defaults to localDate when not supplied by an explicit source date. */
  validFrom?: string;
};

export type VerificationResult = "changed" | "unchanged" | "not_found";

export type Verification = {
  id: number;
  sessionId: string;
  claimId: number;
  checkedAt: string;
  localDate: string;
  result: VerificationResult;
  newValue: string | null;
  url: string | null;
};

export type NewVerification = Omit<Verification, "id">;

const SCHEMA_VERSION = 4;

const MIGRATIONS: Record<number, string> = {
  1: `
    CREATE TABLE turns (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT    NOT NULL,
      role       TEXT    NOT NULL CHECK (role IN ('user', 'assistant')),
      content    TEXT    NOT NULL,
      created_at TEXT    NOT NULL,
      local_date TEXT    NOT NULL
    );
    CREATE INDEX turns_session    ON turns(session_id, id);
    CREATE INDEX turns_local_date ON turns(session_id, local_date);
  `,
  // A claim is an answer's checkable fact, versioned by validity interval.
  // We never overwrite a value: a new observation closes the old row
  // (valid_until, superseded_by) and inserts a new one. That chain is the diff.
  // The *_key columns are the v4 identity keys (S12): fresh databases create
  // the v4 shape directly here; pre-v4 databases gain the columns (and a
  // backfill) from migrateToV4 below. They stay nullable so unmigrated rows
  // are recognisable; saveClaim always writes them.
  2: `
    CREATE TABLE claims (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id    TEXT    NOT NULL,
      subject       TEXT    NOT NULL,
      attribute     TEXT    NOT NULL,
      subject_key   TEXT,
      attribute_key TEXT,
      claim_key     TEXT,
      value         TEXT    NOT NULL,
      url           TEXT,
      quote         TEXT,
      observed_at   TEXT    NOT NULL,
      local_date    TEXT    NOT NULL,
      valid_from    TEXT    NOT NULL,
      valid_until   TEXT,
      superseded_by INTEGER REFERENCES claims(id)
    );
    CREATE INDEX claims_open      ON claims(session_id, subject, attribute, valid_until);
    CREATE INDEX claims_date      ON claims(session_id, local_date);
    CREATE INDEX claims_subject   ON claims(session_id, subject, id);
  `,
  // A verification is the audit trail of a re-check. It exists so "unchanged"
  // is not lost: the claim ledger is idempotent, but knowing a fact was tested
  // today is a different fact from never having tested it.
  3: `
    CREATE TABLE verifications (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id  TEXT NOT NULL,
      claim_id    INTEGER NOT NULL REFERENCES claims(id),
      checked_at  TEXT NOT NULL,
      local_date  TEXT NOT NULL,
      result      TEXT NOT NULL CHECK (result IN ('changed','unchanged','not_found')),
      new_value   TEXT,
      url         TEXT
    );
    CREATE INDEX verifications_claim ON verifications(session_id, claim_id, id);
  `,
};

/**
 * v4 (S12/F6): persisted claim-identity keys. This step is code, not a SQL
 * string, because the backfill must compute `claimKey` (concepts.ts) — a
 * normalisation SQLite cannot express. Pre-v4 databases gain the columns by
 * ALTER and every existing row is backfilled with the same key a fresh
 * `saveClaim` would write, so normalised lookups find pre-migration rows.
 * Fresh databases already created the columns (see migration 2) and simply
 * gain the key indexes here. Runs inside the migration transaction.
 */
function migrateToV4(db: Database.Database): void {
  const columns = new Set(
    (db.pragma("table_info(claims)") as Array<{ name: string }>).map(
      (column) => column.name
    )
  );
  for (const column of ["subject_key", "attribute_key", "claim_key"]) {
    if (!columns.has(column)) {
      db.exec(`ALTER TABLE claims ADD COLUMN ${column} TEXT`);
    }
  }

  const stale = db
    .prepare(
      `SELECT id, subject, attribute FROM claims
       WHERE subject_key IS NULL OR attribute_key IS NULL OR claim_key IS NULL`
    )
    .all() as Array<{ id: number; subject: string; attribute: string }>;
  const backfill = db.prepare(
    `UPDATE claims SET subject_key = ?, attribute_key = ?, claim_key = ?
     WHERE id = ?`
  );
  for (const row of stale) {
    backfill.run(
      subjectKey(row.subject),
      attributeKey(row.attribute),
      claimKey(row.subject, row.attribute),
      row.id
    );
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS claims_key_open
      ON claims(session_id, claim_key, valid_until);
    CREATE INDEX IF NOT EXISTS claims_subject_key
      ON claims(session_id, subject_key, id);
  `);
}

export function openDb(path: string): Database.Database {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });

  const db = new Database(path);
  db.pragma("journal_mode = WAL");

  // user_version is SQLite's built-in migration marker. Throwing on an unknown
  // version beats silently running against a schema written by newer code.
  const version = db.pragma("user_version", { simple: true }) as number;
  if (version > SCHEMA_VERSION) {
    throw new Error(
      `Database at ${path} has schema v${version}, code knows v${SCHEMA_VERSION}`
    );
  }
  for (let next = version + 1; next <= SCHEMA_VERSION; next++) {
    db.transaction(() => {
      // v4 needs the claimKey backfill, so it is a function, not SQL in the
      // table above; every other version is a plain SQL migration string.
      if (next === 4) migrateToV4(db);
      else db.exec(MIGRATIONS[next]);
      db.pragma(`user_version = ${next}`);
    })();
  }

  return db;
}

type Row = {
  id: number;
  session_id: string;
  role: Role;
  content: string;
  created_at: string;
  local_date: string;
};

function toTurn(row: Row): Turn {
  return {
    id: row.id,
    sessionId: row.session_id,
    role: row.role,
    content: row.content,
    createdAt: row.created_at,
    localDate: row.local_date,
  };
}

export function saveTurn(db: Database.Database, turn: NewTurn): Turn {
  const info = db
    .prepare(
      `INSERT INTO turns (session_id, role, content, created_at, local_date)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(
      turn.sessionId,
      turn.role,
      turn.content,
      turn.createdAt,
      turn.localDate
    );

  return { id: Number(info.lastInsertRowid), ...turn };
}

/**
 * Append one message to the session, stamping both time columns from the same
 * instant. Callers pass the turn's `now` so a message's local date cannot land
 * on a different day from the question it belongs to.
 */
export function appendTurn(
  ctx: SessionContext,
  role: Role,
  content: string,
  now: Date
): Turn {
  return saveTurn(ctx.db, {
    sessionId: ctx.sessionId,
    role,
    content,
    createdAt: now.toISOString(),
    localDate: localDateInTz(now, ctx.timeZone),
  });
}

// Oldest first, so the caller can join them into one block without reversing.
export function recentTurns(
  db: Database.Database,
  sessionId: string,
  limit: number
): Turn[] {
  return db
    .prepare(
      `SELECT * FROM turns WHERE session_id = ? ORDER BY id DESC LIMIT ?`
    )
    .all(sessionId, limit)
    .map((row) => toTurn(row as Row))
    .reverse();
}

export function turnsOnDate(
  db: Database.Database,
  sessionId: string,
  localDate: string
): Turn[] {
  return db
    .prepare(
      `SELECT * FROM turns
       WHERE session_id = ? AND local_date = ?
       ORDER BY id ASC`
    )
    .all(sessionId, localDate)
    .map((row) => toTurn(row as Row));
}

export function datesWithTurns(
  db: Database.Database,
  sessionId: string
): string[] {
  return db
    .prepare(
      `SELECT DISTINCT local_date FROM turns
       WHERE session_id = ? ORDER BY local_date DESC`
    )
    .all(sessionId)
    .map((row) => (row as { local_date: string }).local_date);
}

/** One session's headline facts, before any display formatting. */
export type SessionSummary = {
  id: string;
  firstUser: string | null;
  latest: string | null;
  updatedAt: string;
  turns: number;
};

type SessionRow = {
  id: string;
  first_user: string | null;
  latest: string | null;
  updated_at: string;
  turns: number;
};

/**
 * Every session's headline facts, newest activity first: its first user
 * turn (the title source), its latest turn (the preview source), its last
 * update instant and its turn count. Callers format these for display.
 */
export function listSessions(db: Database.Database): SessionSummary[] {
  const rows = db
    .prepare(
      `SELECT t.session_id AS id,
              (SELECT content FROM turns
                WHERE session_id = t.session_id AND role = 'user'
                ORDER BY id ASC LIMIT 1) AS first_user,
              (SELECT content FROM turns
                WHERE session_id = t.session_id
                ORDER BY id DESC LIMIT 1) AS latest,
              MAX(t.created_at) AS updated_at,
              COUNT(*) AS turns
         FROM turns t
        GROUP BY t.session_id
        ORDER BY MAX(t.id) DESC`
    )
    .all() as SessionRow[];

  return rows.map((row) => ({
    id: row.id,
    firstUser: row.first_user,
    latest: row.latest,
    updatedAt: row.updated_at,
    turns: row.turns,
  }));
}

// --- Claim ledger -----------------------------------------------------------

type ClaimRow = {
  id: number;
  session_id: string;
  subject: string;
  attribute: string;
  // Nullable in storage (see migration 2): a row that somehow carries no
  // key is keyed on read, from the same normalisation, never left blank.
  subject_key: string | null;
  attribute_key: string | null;
  claim_key: string | null;
  value: string;
  url: string | null;
  quote: string | null;
  observed_at: string;
  local_date: string;
  valid_from: string;
  valid_until: string | null;
  superseded_by: number | null;
};

function toClaim(row: ClaimRow): Claim {
  return {
    id: row.id,
    sessionId: row.session_id,
    subject: row.subject,
    attribute: row.attribute,
    subjectKey: row.subject_key ?? subjectKey(row.subject),
    attributeKey: row.attribute_key ?? attributeKey(row.attribute),
    claimKey: row.claim_key ?? claimKey(row.subject, row.attribute),
    value: row.value,
    url: row.url,
    quote: row.quote,
    observedAt: row.observed_at,
    localDate: row.local_date,
    validFrom: row.valid_from,
    validUntil: row.valid_until,
    supersededBy: row.superseded_by,
  };
}

export function saveClaim(db: Database.Database, claim: NewClaim): Claim {
  const row = db
    .prepare(
      `INSERT INTO claims
        (session_id, subject, attribute, subject_key, attribute_key, claim_key,
         value, url, quote, observed_at, local_date, valid_from)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING *`
    )
    .get(
      claim.sessionId,
      claim.subject,
      claim.attribute,
      subjectKey(claim.subject),
      attributeKey(claim.attribute),
      claimKey(claim.subject, claim.attribute),
      claim.value,
      claim.url,
      claim.quote,
      claim.observedAt,
      claim.localDate,
      claim.validFrom ?? claim.localDate
    ) as ClaimRow;

  return toClaim(row);
}

/**
 * The currently-believed value for one subject/attribute, or null. Matched
 * by claim key (S12): case/punctuation/whitespace variants of the spellings
 * resolve to the same open claim, so a re-recording supersedes it instead
 * of opening a parallel belief.
 */
export function openClaim(
  db: Database.Database,
  sessionId: string,
  subject: string,
  attribute: string
): Claim | null {
  const row = db
    .prepare(
      `SELECT * FROM claims
       WHERE session_id = ? AND claim_key = ?
         AND valid_until IS NULL
       ORDER BY id DESC LIMIT 1`
    )
    .get(sessionId, claimKey(subject, attribute)) as ClaimRow | undefined;
  return row ? toClaim(row) : null;
}

/** Close a claim at a date and point it at its replacement. Used on re-check. */
export function closeClaim(
  db: Database.Database,
  id: number,
  validUntil: string,
  supersededBy: number
): void {
  db.prepare(
    `UPDATE claims SET valid_until = ?, superseded_by = ?
     WHERE id = ? AND valid_until IS NULL`
  ).run(validUntil, supersededBy, id);
}

/**
 * Close every open row for one claim key except `keepId`, pointing each at
 * `supersededBy` (the row that replaces or survives it). Returns how many
 * rows were closed. Rows written under pre-v4 exact-string keying can leave
 * parallel open claims under one normalised key (S12 follow-up); reconciling
 * that key closes the stale parallels so exactly one current belief per key
 * remains. With the normal single open row this closes nothing.
 */
export function closeOtherOpenClaims(
  db: Database.Database,
  sessionId: string,
  key: string,
  keepId: number,
  validUntil: string,
  supersededBy: number
): number {
  const info = db
    .prepare(
      `UPDATE claims SET valid_until = ?, superseded_by = ?
       WHERE session_id = ? AND claim_key = ?
         AND valid_until IS NULL AND id <> ?`
    )
    .run(validUntil, supersededBy, sessionId, key, keepId);
  return Number(info.changes);
}

/**
 * The latest belief per claim key among the claims observed on a local
 * date, oldest first. A same-day supersede leaves both rows on that date;
 * without the per-key MAX(id) the re-check would compare against the
 * already-superseded wording as if it were a second current belief (S12).
 * Rows from other dates are untouched: each date keeps its own latest.
 */
export function claimsForDate(
  db: Database.Database,
  sessionId: string,
  localDate: string
): Claim[] {
  return (
    db
      .prepare(
        `SELECT * FROM claims
         WHERE session_id = ? AND local_date = ?
           AND id IN (
             SELECT MAX(id) FROM claims
             WHERE session_id = ? AND local_date = ?
             GROUP BY claim_key
           )
         ORDER BY id ASC`
      )
      .all(sessionId, localDate, sessionId, localDate) as ClaimRow[]
  ).map(toClaim);
}

/**
 * All versions of a subject's claims, oldest first — the chain a diff is
 * read from. Matched by subject key, so the chain spans spelling variants.
 */
export function claimsBySubject(
  db: Database.Database,
  sessionId: string,
  subject: string
): Claim[] {
  return (
    db
      .prepare(
        `SELECT * FROM claims
         WHERE session_id = ? AND subject_key = ? ORDER BY id ASC`
      )
      .all(sessionId, subjectKey(subject)) as ClaimRow[]
  ).map(toClaim);
}

/**
 * The current beliefs for a session, newest first. This is what a
 * "what do we know now" recall reads.
 *
 * `limit` bounds the selection in SQL (`LIMIT -1` is SQLite's unbounded),
 * so a caller that only wants the newest few never loads the whole open
 * ledger to slice it. Omitting it keeps the legacy whole-ledger behaviour
 * for the few callers that genuinely read every open claim; ordering is
 * newest-first either way, so `[0]` is the most recently observed belief.
 */
export function openClaims(
  db: Database.Database,
  sessionId: string,
  limit?: number
): Claim[] {
  return (
    db
      .prepare(
        `SELECT * FROM claims
         WHERE session_id = ? AND valid_until IS NULL ORDER BY id DESC LIMIT ?`
      )
      .all(sessionId, limit ?? -1) as ClaimRow[]
  ).map(toClaim);
}

// --- Verification audit trail ----------------------------------------------

type VerificationRow = {
  id: number;
  session_id: string;
  claim_id: number;
  checked_at: string;
  local_date: string;
  result: VerificationResult;
  new_value: string | null;
  url: string | null;
};

function toVerification(row: VerificationRow): Verification {
  return {
    id: row.id,
    sessionId: row.session_id,
    claimId: row.claim_id,
    checkedAt: row.checked_at,
    localDate: row.local_date,
    result: row.result,
    newValue: row.new_value,
    url: row.url,
  };
}

export function saveVerification(
  db: Database.Database,
  verification: NewVerification
): Verification {
  const row = db
    .prepare(
      `INSERT INTO verifications
        (session_id, claim_id, checked_at, local_date, result, new_value, url)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       RETURNING *`
    )
    .get(
      verification.sessionId,
      verification.claimId,
      verification.checkedAt,
      verification.localDate,
      verification.result,
      verification.newValue,
      verification.url
    ) as VerificationRow;
  return toVerification(row);
}

export function verificationsForClaim(
  db: Database.Database,
  sessionId: string,
  claimId: number
): Verification[] {
  return (
    db
      .prepare(
        `SELECT * FROM verifications
         WHERE session_id = ? AND claim_id = ? ORDER BY id ASC`
      )
      .all(sessionId, claimId) as VerificationRow[]
  ).map(toVerification);
}
