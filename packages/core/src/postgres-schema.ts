// The Postgres schema: its migrations, how the writer applies them, and how a reader checks them. Used by postgres-store.ts.
import type pg from 'pg';

// Each entry upgrades the schema by one version. Never edit an old entry once it has shipped; add a new one.
// They mirror the SQLite migrations one for one, so both adapters report the same schema version.
const MIGRATIONS: string[] = [
  `
  CREATE TABLE jobs (
    id TEXT PRIMARY KEY,
    ord BIGINT GENERATED ALWAYS AS IDENTITY,
    repo TEXT NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL
  );
  CREATE INDEX jobs_order ON jobs (created_at, ord);
  CREATE INDEX jobs_status_order ON jobs (status, created_at, ord);
  CREATE TABLE stages (
    id TEXT PRIMARY KEY,
    ord BIGINT GENERATED ALWAYS AS IDENTITY,
    job_id TEXT NOT NULL REFERENCES jobs(id),
    name TEXT NOT NULL,
    status TEXT NOT NULL,
    attempt INTEGER NOT NULL,
    started_at TIMESTAMPTZ NOT NULL,
    ended_at TIMESTAMPTZ,
    output JSONB
  );
  CREATE INDEX stages_job ON stages (job_id, started_at, ord);
  CREATE TABLE events (
    seq BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    id TEXT NOT NULL,
    type TEXT NOT NULL,
    job_id TEXT,
    source TEXT NOT NULL,
    payload JSONB,
    at TIMESTAMPTZ NOT NULL
  );
  CREATE INDEX events_job ON events (job_id, seq);
  `,
  // 2: a job can carry a longer body, such as the issue text.
  `ALTER TABLE jobs ADD COLUMN body TEXT NOT NULL DEFAULT '';`,
  // 3: a small key-value store per plugin.
  `CREATE TABLE plugin_state (
    plugin TEXT NOT NULL,
    key TEXT NOT NULL,
    value JSONB NOT NULL,
    PRIMARY KEY (plugin, key)
  );`,
  // 4: the executor lease (ADR 0010). One row. The unique index on (id, generation) makes generation a "key" column to
  // Postgres: a transaction that reads the row with FOR KEY SHARE (assertLease) then blocks a takeover, which changes the
  // generation, but not a renewal, which changes only expires_at. That is how a takeover waits for the old holder's open
  // transactions while the old holder's heartbeat is never made to wait.
  `CREATE TABLE executor_lease (
    id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
    holder TEXT NOT NULL,
    generation INTEGER NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL
  );
  CREATE UNIQUE INDEX executor_lease_key ON executor_lease (id, generation);`,
  // 5: one claim per stage of a job (ADR 0010). A claim that is not released is live, and only one may be live.
  `CREATE TABLE claims (
    job_id TEXT NOT NULL REFERENCES jobs(id),
    stage TEXT NOT NULL,
    generation INTEGER NOT NULL,
    attempt INTEGER NOT NULL,
    claimed_at TIMESTAMPTZ NOT NULL,
    released_at TIMESTAMPTZ,
    release_reason TEXT,
    PRIMARY KEY (job_id, stage, attempt)
  );
  CREATE UNIQUE INDEX claims_live ON claims (job_id, stage) WHERE released_at IS NULL;`,
  // 6: an event id is a key. An id written twice is refused. Events a handler causes get ids derived from their cause (bus.ts), so a handler run twice meets this index; the stageId guards cover effects outside the record.
  `CREATE UNIQUE INDEX events_id ON events (id);`,
];

/** Held for the length of a migration run, so two processes opening a fresh database cannot both create the tables. */
const MIGRATION_LOCK = 0x42554c47; // "BULG"

/** A reader found no usable schema, and a reader never creates or upgrades one: the kernel (the writer) does. */
export class SchemaNotReadyError extends Error {
  constructor(public readonly reason: 'empty' | 'old', message: string) {
    super(message);
    this.name = 'SchemaNotReadyError';
  }
}

/**
 * Bring the schema up to date in one transaction: all pending migrations apply, or none do. The advisory lock makes a second
 * process that opens the same database at the same moment wait, then find nothing left to do. The version lives in
 * `bulig_schema`, one row; Postgres has no user_version.
 */
export async function migrate(client: pg.Client): Promise<void> {
  await client.query('BEGIN');
  try {
    await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK]);
    await client.query('CREATE TABLE IF NOT EXISTS bulig_schema (id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id), version INTEGER NOT NULL)');
    const current = (await client.query<{ version: number }>('SELECT version FROM bulig_schema')).rows[0]?.version ?? 0;
    if (current > MIGRATIONS.length) {
      throw new Error(`This database is at schema version ${current}, but this Bulig only knows ${MIGRATIONS.length}. Upgrade Bulig before opening it.`);
    }
    for (let v = current; v < MIGRATIONS.length; v++) await client.query(MIGRATIONS[v]!);
    if (current < MIGRATIONS.length) {
      await client.query('INSERT INTO bulig_schema (id, version) VALUES (TRUE, $1) ON CONFLICT (id) DO UPDATE SET version = EXCLUDED.version', [MIGRATIONS.length]);
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  }
}

/** What a reader does instead of migrating: look, and refuse unless the schema is there and is the one this code knows. */
export async function checkSchema(client: pg.Client): Promise<void> {
  const has = (await client.query<{ has: boolean }>("SELECT to_regclass('bulig_schema') IS NOT NULL AS has")).rows[0]?.has;
  if (!has) throw new SchemaNotReadyError('empty', 'The database has no Bulig schema yet. Run a job first (the kernel creates it).');
  const current = (await client.query<{ version: number }>('SELECT version FROM bulig_schema')).rows[0]?.version ?? 0;
  if (current > MIGRATIONS.length) {
    throw new Error(`This database is at schema version ${current}, but this Bulig only knows ${MIGRATIONS.length}. Upgrade Bulig before opening it.`);
  }
  if (current < MIGRATIONS.length) {
    throw new SchemaNotReadyError('old', `This database is at schema version ${current} and this Bulig needs ${MIGRATIONS.length}. Start the kernel (serve, or run) so it upgrades the database first. A read-only command does not.`);
  }
}
