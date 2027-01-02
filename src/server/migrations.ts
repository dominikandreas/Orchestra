import type { Database } from 'bun:sqlite';

/**
 * Versioned SQLite schema migrations.
 *
 * `PRAGMA user_version` tracks the applied schema version. Every migration is
 * idempotent (all statements use IF NOT EXISTS), so a mid-batch failure can be
 * safely retried from the last committed version. Each migration runs as one
 * exec batch whose final statement bumps user_version.
 */
export interface SchemaMigration {
  version: number;
  description: string;
  statements: readonly string[];
}

/**
 * v1 is the bootstrap DDL previously executed inline at store startup; it is
 * kept statement-for-statement identical so existing databases (already at
 * user_version=1) are recognised as current and never re-created.
 */
export const SCHEMA_MIGRATIONS: readonly SchemaMigration[] = [
  {
    version: 1,
    description: 'Bootstrap records, events, and job event indexes',
    statements: [
      'CREATE TABLE IF NOT EXISTS records(kind TEXT NOT NULL,id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(kind,id))',
      'CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT,job TEXT NOT NULL,type TEXT NOT NULL,data TEXT NOT NULL,created TEXT NOT NULL)',
      'CREATE INDEX IF NOT EXISTS events_job ON events(job,seq)',
      'CREATE INDEX IF NOT EXISTS events_job_type ON events(job,type)'
    ]
  },
  {
    version: 2,
    description: 'Explicit covering index events(job,type,seq) for eventsByType scans',
    statements: ['CREATE INDEX IF NOT EXISTS events_job_type_seq ON events(job,type,seq)']
  },
  {
    version: 3,
    description: 'Covering index events(job,created) for latest event timestamp lookups',
    statements: ['CREATE INDEX IF NOT EXISTS events_job_created ON events(job,created)']
  }
];

export function currentSchemaVersion(db: Database): number {
  const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
  return Number(row?.user_version ?? 0);
}

/**
 * Apply every migration above `PRAGMA user_version` in ascending order.
 *
 * Read-only workers (RELAY_STORE_ROLE=readonly) never write; the startup loop
 * in store.ts already skips migrations for them, and this guard is
 * defense-in-depth: it returns the current version untouched.
 */
export function runSchemaMigrations(db: Database, opts: { readOnly: boolean }): number {
  if (opts.readOnly) return currentSchemaVersion(db);
  const current = currentSchemaVersion(db);
  for (const migration of SCHEMA_MIGRATIONS) {
    if (migration.version <= current) continue;
    const batch = [...migration.statements, `PRAGMA user_version=${migration.version}`];
    db.exec(batch.join('; '));
  }
  return currentSchemaVersion(db);
}
