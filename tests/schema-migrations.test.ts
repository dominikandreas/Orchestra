import { test, afterAll } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { currentSchemaVersion, runSchemaMigrations, SCHEMA_MIGRATIONS } from '../src/server/migrations.js';
import { createTempRoot, cleanupTempRoot } from './helpers/temp-dir.js';

const { root: suiteRoot } = await createTempRoot('orchestra-schema-migrations-');
const { DATA_MIGRATIONS } = await import('../src/server/data-migrations.js');
const store = await import('../src/server/store.js');

afterAll(async () => {
  await cleanupTempRoot(suiteRoot, store.db);
});

const LEGACY_V1_DDL =
  'CREATE TABLE IF NOT EXISTS records(kind TEXT NOT NULL,id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(kind,id)); CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT,job TEXT NOT NULL,type TEXT NOT NULL,data TEXT NOT NULL,created TEXT NOT NULL); CREATE INDEX IF NOT EXISTS events_job ON events(job,seq); CREATE INDEX IF NOT EXISTS events_job_type ON events(job,type); PRAGMA user_version=1;';

function tempDb(): { db: Database; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'relay-migrations-'));
  const file = join(dir, 'test.sqlite');
  return { db: new Database(file), file };
}

function indexNames(db: Database): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='events'").all() as { name: string }[])
    .map((r) => r.name);
}

test('schema migrations: fresh database reaches user_version 3 with all tables and indexes', () => {
  const { db, file } = tempDb();
  try {
    assert.equal(currentSchemaVersion(db), 0);
    const applied = runSchemaMigrations(db, { readOnly: false });
    assert.equal(applied, 3);
    assert.equal(currentSchemaVersion(db), 3);
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name);
    assert.ok(tables.includes('records'));
    assert.ok(tables.includes('events'));
    const indexes = indexNames(db);
    for (const name of ['events_job', 'events_job_type', 'events_job_type_seq', 'events_job_created']) assert.ok(indexes.includes(name), `missing index ${name}`);
    // Re-running is a no-op (idempotent).
    assert.equal(runSchemaMigrations(db, { readOnly: false }), 3);
    assert.equal(currentSchemaVersion(db), 3);
  } finally {
    db.close();
    rmSync(join(file, '..'), { recursive: true, force: true });
  }
});

test('schema migrations: existing v1 database upgrades idempotently to v3', () => {
  const { db, file } = tempDb();
  try {
    db.exec(LEGACY_V1_DDL);
    assert.equal(currentSchemaVersion(db), 1);
    db.exec("INSERT INTO events(job,type,data,created) VALUES('j1','notice','{}','2026-01-01T00:00:00.000Z')");
    assert.equal(runSchemaMigrations(db, { readOnly: false }), 3);
    assert.equal(currentSchemaVersion(db), 3);
    // v1 data survived the additive upgrade and remains readable through the covering index shape.
    const rows = db.prepare('SELECT * FROM events WHERE job=? AND type=? AND seq>? ORDER BY seq').all('j1', 'notice', 0);
    assert.equal(rows.length, 1);
    assert.equal(runSchemaMigrations(db, { readOnly: false }), 3);
    assert.equal(currentSchemaVersion(db), 3);
  } finally {
    db.close();
    rmSync(join(file, '..'), { recursive: true, force: true });
  }
});

test('schema migrations: read-only workers never write', () => {
  const { db, file } = tempDb();
  try {
    db.exec(LEGACY_V1_DDL);
    assert.equal(runSchemaMigrations(db, { readOnly: true }), 1);
    assert.equal(currentSchemaVersion(db), 1);
    assert.ok(!indexNames(db).includes('events_job_type_seq'));
  } finally {
    db.close();
    rmSync(join(file, '..'), { recursive: true, force: true });
  }
});

test('schema migrations: eventsByType query plan remains valid after the v2 index', () => {
  const { db, file } = tempDb();
  try {
    runSchemaMigrations(db, { readOnly: false });
    // The covering index exists; the planner may still prefer events_job_type because
    // events.seq is the rowid, so assert only that the plan uses a job/type index
    // (never a full scan) — behavior is planner-driven and must not regress.
    const plan = db
      .prepare('EXPLAIN QUERY PLAN SELECT * FROM events WHERE job=? AND type=? AND seq>? ORDER BY seq')
      .all() as { detail: string }[];
    assert.ok(plan.length > 0);
    assert.ok(plan.every((row) => /USING (COVERING )?INDEX/.test(row.detail)), `unexpected plan: ${JSON.stringify(plan)}`);
  } finally {
    db.close();
    rmSync(join(file, '..'), { recursive: true, force: true });
  }
});

test('migrations registry: SCHEMA_MIGRATIONS is ascending and DATA_MIGRATIONS lists all startup data migrations', () => {
  const versions = SCHEMA_MIGRATIONS.map((m) => m.version);
  assert.deepEqual(versions, [...versions].sort((a, b) => a - b));
  assert.equal(new Set(versions).size, versions.length);
  for (const m of SCHEMA_MIGRATIONS) assert.ok(m.description && m.statements.length > 0);
  assert.deepEqual(DATA_MIGRATIONS.map((m) => m.id), ['previews-to-deployments', 'legacy-project-conversations', 'empty-canonical-change-conversations']);
});

test('schema migrations: latest event timestamp query uses events_job_created covering index', () => {
  const { db, file } = tempDb();
  try {
    runSchemaMigrations(db, { readOnly: false });
    const plan = db
      .prepare('EXPLAIN QUERY PLAN SELECT MAX(created) AS lastCreated FROM events WHERE job=?')
      .all() as { detail: string }[];
    assert.ok(plan.length > 0);
    assert.ok(
      plan.some((row) => /USING COVERING INDEX events_job_created/.test(row.detail)),
      `expected covering index events_job_created in plan: ${JSON.stringify(plan)}`
    );
  } finally {
    db.close();
    rmSync(join(file, '..'), { recursive: true, force: true });
  }
});

test('store startup applies migrations: fresh store database is at user_version 3', () => {
  const version = (store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  assert.equal(version, 3);
  assert.ok(indexNames(store.db).includes('events_job_type_seq'));
  assert.ok(indexNames(store.db).includes('events_job_created'));
});
