import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  WORKSPACE_ARTIFACT_MAX_FILE_BYTES,
  WORKSPACE_ARTIFACT_RESERVATION_TTL_MS,
} from '../../shared/workspace-artifacts.js';
import migrations from './drizzle/migrations.js';
import type { Platform } from './platform.js';
import { createSqliteStorage } from './sqlite-test-storage.js';
import {
  commitArtifact,
  createWorkspaceArtifactIndex,
  reserveArtifactUpload,
  sweepWorkspaceArtifactOrphans,
} from './workspace-artifacts.js';

const SANDBOX_ID = 'sandbox-1';
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

async function sqliteFixture(options: { rollbackKv?: boolean } = {}) {
  const sqlite = new DatabaseSync(':memory:');
  onTestFinished(() => sqlite.close());
  const kv = new Map<string, unknown>();
  const counters = { transactions: 0, kvReads: 0, kvLists: 0, kvDeletes: 0 };
  const statements: Array<{ sql: string; params: SQLInputValue[] }> = [];
  const storage = createSqliteStorage(sqlite, {
    kvStore: kv,
    rollbackKv: options.rollbackKv,
    onExec: (sql, params) => statements.push({ sql, params }),
    onTransaction: () => {
      counters.transactions += 1;
    },
    onKvRead: () => {
      counters.kvReads += 1;
    },
    onKvList: () => {
      counters.kvLists += 1;
    },
    onKvDelete: () => {
      counters.kvDeletes += 1;
    },
  });
  const db = drizzle(storage);
  await migrate(db, migrations);
  counters.transactions = 0;
  counters.kvReads = 0;
  counters.kvLists = 0;
  counters.kvDeletes = 0;
  statements.length = 0;
  const index = createWorkspaceArtifactIndex({
    db,
    storage,
    sandboxId: SANDBOX_ID,
    now: () => 1_000,
  });
  const insertArtifact = (input: { path: string; hash: string; size: number }) => {
    sqlite
      .prepare(
        `INSERT INTO workspace_artifacts (
          relative_path, object_key, content_hash, size_bytes, content_type, updated_at
        ) VALUES (?, ?, ?, ?, 'text/plain', 1)`
      )
      .run(input.path, `${SANDBOX_ID}/stored`, input.hash, input.size);
    kv.set('workspace_artifacts_revision', 1);
  };
  return { index, kv, counters, sqlite, statements, insertArtifact };
}

describe('workspace artifact index reserve short-circuit', () => {
  it('returns unchanged without a transaction, orphan, or reservation when hash and size match', async () => {
    const { index, kv, counters, insertArtifact } = await sqliteFixture();
    insertArtifact({ path: 'report.txt', hash: HASH_A, size: 4 });
    counters.transactions = 0;

    expect(
      index.reserve({ relativePath: 'report.txt', sizeBytes: 4, contentHash: HASH_A })
    ).toEqual({ status: 'unchanged', revision: 1 });
    expect(counters.transactions).toBe(0);
    expect([...kv.keys()].filter(key => key.startsWith('workspace_artifact_reservation:'))).toEqual(
      []
    );
  });

  it('still reserves when the content hash matches but the size differs', async () => {
    const { index, kv, counters, insertArtifact } = await sqliteFixture();
    insertArtifact({ path: 'report.txt', hash: HASH_A, size: 4 });
    counters.transactions = 0;

    const reserved = index.reserve({
      relativePath: 'report.txt',
      sizeBytes: 5,
      contentHash: HASH_A,
    });
    expect(reserved.status).toBe('ok');
    expect(counters.transactions).toBe(1);
    const reservations = [...kv.keys()].filter(key =>
      key.startsWith('workspace_artifact_reservation:')
    );
    expect(reservations).toHaveLength(1);
  });

  it('still reserves when the content hash differs', async () => {
    const { index, insertArtifact } = await sqliteFixture();
    insertArtifact({ path: 'report.txt', hash: HASH_A, size: 4 });

    const reserved = index.reserve({
      relativePath: 'report.txt',
      sizeBytes: 4,
      contentHash: HASH_B,
    });
    expect(reserved.status).toBe('ok');
  });
});

function committedAggregateQueries(statements: Array<{ sql: string; params: SQLInputValue[] }>) {
  return statements.filter(
    statement =>
      /^\s*select\b/i.test(statement.sql) &&
      /from\s+[`"]?workspace_artifacts[`"]?(?:\s|$)/i.test(statement.sql) &&
      /\b(?:count|sum)\s*\(/i.test(statement.sql)
  );
}

const TOTALS_KEY = 'workspace_artifacts_totals';

describe('workspace artifact committed totals', () => {
  it('keeps sequential uploads within one committed aggregate query', async () => {
    const { index, kv, statements } = await sqliteFixture();
    statements.length = 0;

    for (let position = 0; position < 12; position += 1) {
      const relativePath = `uploads/${position}.txt`;
      const contentHash = position.toString(16).padStart(64, '0');
      const reserved = index.reserve({ relativePath, sizeBytes: 10, contentHash });
      expect(reserved.status).toBe('ok');
      if (reserved.status !== 'ok') throw new Error('reserve failed');
      expect(
        index.commit({
          relativePath,
          objectKey: reserved.objectKey,
          contentHash,
          sizeBytes: 10,
          contentType: 'text/plain',
        })
      ).toEqual({ status: 'committed', revision: position + 1 });
    }

    expect(committedAggregateQueries(statements)).toHaveLength(1);
    expect(kv.get(TOTALS_KEY)).toEqual({ revision: 12, count: 12, bytes: 120 });
  });

  it('rebuilds missing, invalid, and revision-mismatched totals before applying quota', async () => {
    const { index, kv, sqlite, statements } = await sqliteFixture();
    const insert = sqlite.prepare(
      `INSERT INTO workspace_artifacts (
        relative_path, object_key, content_hash, size_bytes, content_type, updated_at
      ) VALUES (?, ?, ?, ?, 'text/plain', 1)`
    );
    for (let position = 0; position < 3; position += 1) {
      insert.run(`seed/${position}.bin`, `${SANDBOX_ID}/seed-${position}`, HASH_A, 10);
    }
    kv.set('workspace_artifacts_revision', 2);
    statements.length = 0;

    expect(index.reserve({ relativePath: 'missing.bin', sizeBytes: 5 }).status).toBe('ok');
    expect(kv.get(TOTALS_KEY)).toEqual({ revision: 2, count: 3, bytes: 30 });

    kv.set(TOTALS_KEY, { revision: 2, count: -1, bytes: 30 });
    expect(index.reserve({ relativePath: 'invalid.bin', sizeBytes: 5 }).status).toBe('ok');
    expect(kv.get(TOTALS_KEY)).toEqual({ revision: 2, count: 3, bytes: 30 });

    kv.set('workspace_artifacts_revision', 3);
    kv.set(TOTALS_KEY, { revision: 2, count: 0, bytes: 0 });
    expect(index.reserve({ relativePath: 'mismatch.bin', sizeBytes: 5 }).status).toBe('ok');
    expect(kv.get(TOTALS_KEY)).toEqual({ revision: 3, count: 3, bytes: 30 });
    expect(committedAggregateQueries(statements)).toHaveLength(3);
  });

  it('rebuilds stale totals before rejecting over-quota uploads', async () => {
    const { index, kv, sqlite } = await sqliteFixture();
    const insert = sqlite.prepare(
      `INSERT INTO workspace_artifacts (
        relative_path, object_key, content_hash, size_bytes, content_type, updated_at
      ) VALUES (?, ?, ?, ?, 'text/plain', 1)`
    );
    for (let position = 0; position < 10; position += 1) {
      insert.run(
        `bulk/${position}.bin`,
        `${SANDBOX_ID}/seed-${position}`,
        HASH_A,
        WORKSPACE_ARTIFACT_MAX_FILE_BYTES
      );
    }
    kv.set('workspace_artifacts_revision', 2);
    kv.set(TOTALS_KEY, { revision: 1, count: 0, bytes: 0 });

    expect(index.reserve({ relativePath: 'overflow.bin', sizeBytes: 1 })).toEqual({
      status: 'quota_exceeded',
    });
    expect(kv.get(TOTALS_KEY)).toEqual({
      revision: 2,
      count: 10,
      bytes: 10 * WORKSPACE_ARTIFACT_MAX_FILE_BYTES,
    });
  });

  it('updates totals on commit, replacement, deletion, and clear', async () => {
    const { index, kv } = await sqliteFixture();
    const first = index.reserve({
      relativePath: 'dir/report.txt',
      sizeBytes: 10,
      contentHash: HASH_A,
    });
    if (first.status !== 'ok') throw new Error('reserve failed');
    expect(
      index.commit({
        relativePath: 'dir/report.txt',
        objectKey: first.objectKey,
        contentHash: HASH_A,
        sizeBytes: 10,
        contentType: 'text/plain',
      })
    ).toEqual({ status: 'committed', revision: 1 });
    expect(kv.get(TOTALS_KEY)).toEqual({ revision: 1, count: 1, bytes: 10 });

    const replacement = index.reserve({
      relativePath: 'dir/report.txt',
      sizeBytes: 4,
      contentHash: HASH_B,
    });
    if (replacement.status !== 'ok') throw new Error('replacement reserve failed');
    expect(
      index.commit({
        relativePath: 'dir/report.txt',
        objectKey: replacement.objectKey,
        contentHash: HASH_B,
        sizeBytes: 4,
        contentType: 'text/plain',
      })
    ).toEqual({ status: 'committed', revision: 2 });
    expect(kv.get(TOTALS_KEY)).toEqual({ revision: 2, count: 1, bytes: 4 });

    expect(index.deleteForUser({ relativePath: 'dir/report.txt', expectedHash: HASH_B })).toEqual({
      status: 'deleted',
      revision: 3,
    });
    expect(kv.get(TOTALS_KEY)).toEqual({ revision: 3, count: 0, bytes: 0 });

    const second = index.reserve({
      relativePath: 'dir/other.txt',
      sizeBytes: 7,
      contentHash: HASH_A,
    });
    if (second.status !== 'ok') throw new Error('second reserve failed');
    expect(
      index.commit({
        relativePath: 'dir/other.txt',
        objectKey: second.objectKey,
        contentHash: HASH_A,
        sizeBytes: 7,
        contentType: 'text/plain',
      })
    ).toEqual({ status: 'committed', revision: 4 });
    expect(index.clear()).toBe(1);
    expect(kv.get(TOTALS_KEY)).toEqual({ revision: 5, count: 0, bytes: 0 });
  });

  it('rolls totals back with the artifact transaction', async () => {
    const { index, kv, sqlite } = await sqliteFixture({ rollbackKv: true });
    const reserved = index.reserve({
      relativePath: 'rollback.txt',
      sizeBytes: 9,
      contentHash: HASH_A,
    });
    if (reserved.status !== 'ok') throw new Error('reserve failed');
    const beforeTotals = kv.get(TOTALS_KEY);
    sqlite.exec(
      "CREATE TRIGGER fail_artifact_insert BEFORE INSERT ON workspace_artifacts BEGIN SELECT RAISE(ABORT, 'failure'); END;"
    );

    expect(() =>
      index.commit({
        relativePath: 'rollback.txt',
        objectKey: reserved.objectKey,
        contentHash: HASH_A,
        sizeBytes: 9,
        contentType: 'text/plain',
      })
    ).toThrow();
    expect(kv.get(TOTALS_KEY)).toEqual(beforeTotals);
    expect(kv.has(`workspace_artifact_reservation:${reserved.objectKey}`)).toBe(true);
    expect(sqlite.prepare('SELECT object_key FROM workspace_artifact_orphans').all()).toEqual([
      { object_key: reserved.objectKey },
    ]);
  });
});

describe('workspace artifact queued orphan bytes', () => {
  it('charges non-replay queued orphan bytes against the reservation quota', async () => {
    const { index, sqlite, insertArtifact } = await sqliteFixture();
    for (let position = 0; position < 9; position += 1) {
      insertArtifact({
        path: `bulk/${position}.bin`,
        hash: `${position}`.padStart(64, '0'),
        size: WORKSPACE_ARTIFACT_MAX_FILE_BYTES,
      });
    }
    sqlite
      .prepare(
        'INSERT INTO workspace_artifact_orphans (object_key, size_bytes, queued_at) VALUES (?, ?, ?)'
      )
      .run(`${SANDBOX_ID}/orphan`, WORKSPACE_ARTIFACT_MAX_FILE_BYTES, 1);

    expect(index.reserve({ relativePath: 'overflow.bin', sizeBytes: 1 })).toEqual({
      status: 'busy',
    });
  });

  it('returns quota_exceeded when committed bytes alone exceed the byte quota', async () => {
    const { index, insertArtifact } = await sqliteFixture();
    for (let position = 0; position < 10; position += 1) {
      insertArtifact({
        path: `bulk/${position}.bin`,
        hash: `${position}`.padStart(64, '0'),
        size: WORKSPACE_ARTIFACT_MAX_FILE_BYTES,
      });
    }

    expect(
      index.reserve({ relativePath: 'overflow.bin', sizeBytes: WORKSPACE_ARTIFACT_MAX_FILE_BYTES })
    ).toEqual({ status: 'quota_exceeded' });
  });

  it('excludes spilled replay receipts from the queued orphan byte quota', async () => {
    const { index, sqlite, insertArtifact } = await sqliteFixture();
    for (let position = 0; position < 9; position += 1) {
      insertArtifact({
        path: `bulk/${position}.bin`,
        hash: `${position}`.padStart(64, '0'),
        size: WORKSPACE_ARTIFACT_MAX_FILE_BYTES,
      });
    }
    sqlite
      .prepare(
        'INSERT INTO workspace_artifact_orphans (object_key, size_bytes, queued_at) VALUES (?, ?, ?)'
      )
      .run(`v1-idempotency/replay/${SANDBOX_ID}.json`, WORKSPACE_ARTIFACT_MAX_FILE_BYTES, 1);

    expect(
      index.reserve({
        relativePath: 'replay-free.bin',
        sizeBytes: WORKSPACE_ARTIFACT_MAX_FILE_BYTES,
      }).status
    ).toBe('ok');
  });

  it('charges other queued orphan bytes when committing a new artifact', async () => {
    const { index, sqlite, insertArtifact } = await sqliteFixture();
    for (let position = 0; position < 9; position += 1) {
      insertArtifact({
        path: `bulk/${position}.bin`,
        hash: `${position}`.padStart(64, '0'),
        size: WORKSPACE_ARTIFACT_MAX_FILE_BYTES,
      });
    }
    const reserved = index.reserve({ relativePath: 'new.bin', sizeBytes: 1 });
    if (reserved.status !== 'ok') throw new Error('reserve failed');
    sqlite
      .prepare(
        'INSERT INTO workspace_artifact_orphans (object_key, size_bytes, queued_at) VALUES (?, ?, ?)'
      )
      .run(`${SANDBOX_ID}/orphan`, WORKSPACE_ARTIFACT_MAX_FILE_BYTES, 1);

    expect(
      index.commit({
        relativePath: 'new.bin',
        objectKey: reserved.objectKey,
        contentHash: HASH_A,
        sizeBytes: 1,
        contentType: 'text/plain',
      })
    ).toEqual({ status: 'busy' });
    const rejected = sqlite
      .prepare('SELECT size_bytes FROM workspace_artifact_orphans WHERE object_key = ?')
      .get(reserved.objectKey) as { size_bytes: number } | undefined;
    expect(rejected?.size_bytes).toBe(0);
  });

  it('stops charging a rejected upload when committed bytes alone exceed the byte quota', async () => {
    const { index, kv, sqlite, insertArtifact } = await sqliteFixture();
    const reserved = index.reserve({ relativePath: 'new.bin', sizeBytes: 1 });
    if (reserved.status !== 'ok') throw new Error('reserve failed');
    for (let position = 0; position < 10; position += 1) {
      insertArtifact({
        path: `bulk/${position}.bin`,
        hash: `${position}`.padStart(64, '0'),
        size: WORKSPACE_ARTIFACT_MAX_FILE_BYTES,
      });
    }

    expect(
      index.commit({
        relativePath: 'new.bin',
        objectKey: reserved.objectKey,
        contentHash: HASH_A,
        sizeBytes: 1,
        contentType: 'text/plain',
      })
    ).toEqual({ status: 'quota_exceeded' });
    const rejected = sqlite
      .prepare('SELECT size_bytes FROM workspace_artifact_orphans WHERE object_key = ?')
      .get(reserved.objectKey) as { size_bytes: number } | undefined;
    expect(rejected?.size_bytes).toBe(0);
    expect(kv.has(`workspace_artifact_reservation:${reserved.objectKey}`)).toBe(false);
  });

  it('charges the full replacement size when queued orphan bytes are pending', async () => {
    const { index, sqlite, insertArtifact } = await sqliteFixture();
    insertArtifact({
      path: 'target.bin',
      hash: HASH_A,
      size: WORKSPACE_ARTIFACT_MAX_FILE_BYTES,
    });
    for (let position = 0; position < 8; position += 1) {
      insertArtifact({
        path: `bulk/${position}.bin`,
        hash: `${position}`.padStart(64, '0'),
        size: WORKSPACE_ARTIFACT_MAX_FILE_BYTES,
      });
    }
    sqlite
      .prepare(
        'INSERT INTO workspace_artifact_orphans (object_key, size_bytes, queued_at) VALUES (?, ?, ?)'
      )
      .run(`${SANDBOX_ID}/orphan`, WORKSPACE_ARTIFACT_MAX_FILE_BYTES, 1);

    expect(
      index.reserve({
        relativePath: 'target.bin',
        sizeBytes: WORKSPACE_ARTIFACT_MAX_FILE_BYTES,
      })
    ).toEqual({ status: 'busy' });
  });
});

function queryPlansFor(
  sqlite: DatabaseSync,
  statements: Array<{ sql: string; params: SQLInputValue[] }>,
  pattern: RegExp
): string[] {
  const query = statements.find(
    statement => pattern.test(statement.sql) && /workspace_artifact_orphans/i.test(statement.sql)
  );
  expect(query).toBeDefined();
  return sqlite
    .prepare(`EXPLAIN QUERY PLAN ${query!.sql}`)
    .all(...(query!.params as SQLInputValue[]))
    .map(row => {
      const detail = (row as { detail?: unknown }).detail;
      return typeof detail === 'string' ? detail : '';
    });
}

function expectIndexedSearch(plans: string[], indexName: string): void {
  const scans = plans.filter(detail => /^(?:SEARCH|SCAN)\b/i.test(detail));
  expect(scans.length).toBeGreaterThan(0);
  expect(
    scans.every(
      detail =>
        detail.startsWith('SEARCH ') && detail.includes('USING') && detail.includes(indexName)
    )
  ).toBe(true);
  expect(plans.some(detail => detail.includes('TEMP B-TREE'))).toBe(false);
  expect(plans.some(detail => /^SCAN workspace_artifact_orphans/i.test(detail))).toBe(false);
}

describe('workspace artifact orphan queries', () => {
  it('only claim orphans whose reservation TTL has elapsed without reading KV for future orphans', async () => {
    const { index, sqlite, counters, statements } = await sqliteFixture();
    const at = 60 * 60 * 1_000;
    sqlite
      .prepare('INSERT INTO workspace_artifact_orphans (object_key, queued_at) VALUES (?, ?)')
      .run(`${SANDBOX_ID}/future`, at);
    counters.kvReads = 0;
    statements.length = 0;

    expect(index.claimOrphans(100, at)).toEqual([]);
    expect(counters.kvReads).toBe(0);
    const plans = queryPlansFor(sqlite, statements, /^\s*select\b/i);
    expectIndexedSearch(plans, 'workspace_artifact_orphans_queued_at_object_key_idx');
    expect(plans.some(detail => detail.includes('queued_at<?'))).toBe(true);
  });

  it('aggregates non-replay orphans on both sides of the replay range with one indexed query during reserve', async () => {
    const { index, kv, sqlite, statements, insertArtifact } = await sqliteFixture();
    for (let position = 0; position < 6; position += 1) {
      insertArtifact({
        path: `bulk/${position}.bin`,
        hash: `${position}`.padStart(64, '0'),
        size: WORKSPACE_ARTIFACT_MAX_FILE_BYTES,
      });
    }
    const insertOrphan = sqlite.prepare(
      'INSERT INTO workspace_artifact_orphans (object_key, size_bytes, queued_at) VALUES (?, ?, ?)'
    );
    // Committed artifacts use 6 slots; each non-replay side adds 2 more. Together they push
    // the 50 MB reservation over the byte quota, but dropping either side leaves it fitting.
    insertOrphan.run(`${SANDBOX_ID}/orphan-a`, WORKSPACE_ARTIFACT_MAX_FILE_BYTES, 1);
    insertOrphan.run(`${SANDBOX_ID}/orphan-b`, WORKSPACE_ARTIFACT_MAX_FILE_BYTES, 1);
    insertOrphan.run('v1-idempotency0/orphan-a', WORKSPACE_ARTIFACT_MAX_FILE_BYTES, 1);
    insertOrphan.run('v1-idempotency0/orphan-b', WORKSPACE_ARTIFACT_MAX_FILE_BYTES, 1);
    insertOrphan.run(
      'v1-idempotency/workspace/replay.json',
      4 * WORKSPACE_ARTIFACT_MAX_FILE_BYTES,
      1
    );
    statements.length = 0;

    expect(
      index.reserve({ relativePath: 'busy.bin', sizeBytes: WORKSPACE_ARTIFACT_MAX_FILE_BYTES })
        .status
    ).toBe('busy');
    const orphanQueries = statements.filter(
      statement =>
        /^\s*select\b/i.test(statement.sql) && /workspace_artifact_orphans/i.test(statement.sql)
    );
    expect(orphanQueries).toHaveLength(1);
    expectIndexedSearch(
      queryPlansFor(sqlite, statements, /^\s*select\b/i),
      'sqlite_autoindex_workspace_artifact_orphans_1'
    );

    // The replay receipt alone would exceed the quota if it were charged, so an accepted
    // reservation shows it stays excluded while the indexed aggregate still runs once.
    sqlite
      .prepare('DELETE FROM workspace_artifact_orphans WHERE object_key NOT LIKE ?')
      .run('v1-idempotency/%');
    statements.length = 0;

    expect(
      index.reserve({ relativePath: 'valid.bin', sizeBytes: WORKSPACE_ARTIFACT_MAX_FILE_BYTES })
        .status
    ).toBe('ok');
    expect(
      statements.filter(
        statement =>
          /^\s*select\b/i.test(statement.sql) && /workspace_artifact_orphans/i.test(statement.sql)
      )
    ).toHaveLength(1);
    expect(
      sqlite
        .prepare('SELECT object_key FROM workspace_artifact_orphans WHERE object_key LIKE ?')
        .all('v1-idempotency/%')
    ).toEqual([{ object_key: 'v1-idempotency/workspace/replay.json' }]);
    expect(
      [...kv.keys()].filter(key => key.startsWith('workspace_artifact_reservation:'))
    ).toHaveLength(1);
  });

  it('short-circuits committed quota rejections before listing KV or querying orphans', async () => {
    const { index, counters, statements, insertArtifact } = await sqliteFixture();
    for (let position = 0; position < 10; position += 1) {
      insertArtifact({
        path: `bulk/${position}.bin`,
        hash: `${position}`.padStart(64, '0'),
        size: WORKSPACE_ARTIFACT_MAX_FILE_BYTES,
      });
    }
    counters.kvLists = 0;
    statements.length = 0;

    expect(
      index.reserve({ relativePath: 'overflow.bin', sizeBytes: WORKSPACE_ARTIFACT_MAX_FILE_BYTES })
    ).toEqual({ status: 'quota_exceeded' });
    expect(counters.kvLists).toBe(0);
    expect(
      statements.filter(
        statement =>
          /^\s*select\b/i.test(statement.sql) && /workspace_artifact_orphans/i.test(statement.sql)
      )
    ).toEqual([]);
  });

  it('expires replay orphans through a primary-key range search', async () => {
    const { index, sqlite, statements } = await sqliteFixture();
    sqlite
      .prepare(
        'INSERT INTO workspace_artifact_orphans (object_key, size_bytes, queued_at) VALUES (?, ?, ?)'
      )
      .run('v1-idempotency/workspace/replay.json', 0, 5_000);
    statements.length = 0;

    index.expireReplayArtifacts('v1-idempotency/workspace/');
    const plans = queryPlansFor(sqlite, statements, /^\s*update\b/i);
    expectIndexedSearch(plans, 'sqlite_autoindex_workspace_artifact_orphans_1');
    expect(plans.some(detail => detail.includes('object_key>? AND object_key<?'))).toBe(true);
    expect(
      sqlite
        .prepare('SELECT queued_at FROM workspace_artifact_orphans WHERE object_key = ?')
        .get('v1-idempotency/workspace/replay.json')
    ).toEqual({ queued_at: 1_000 });
  });

  it('reads and claims orphans through the queued_at covering index without a temp sort', async () => {
    const { index, sqlite, statements } = await sqliteFixture();
    sqlite
      .prepare('INSERT INTO workspace_artifact_orphans (object_key, queued_at) VALUES (?, ?)')
      .run(`${SANDBOX_ID}/orphan`, 1);

    const plans: string[] = [];
    const recordPlan = (run: () => void) => {
      statements.length = 0;
      run();
      const query = statements.find(
        statement =>
          /^\s*select\b/i.test(statement.sql) && /workspace_artifact_orphans/i.test(statement.sql)
      );
      expect(query).toBeDefined();
      const plan = sqlite
        .prepare(`EXPLAIN QUERY PLAN ${query!.sql}`)
        .all(...(query!.params as SQLInputValue[]));
      for (const row of plan) {
        const detail = (row as { detail?: unknown }).detail;
        plans.push(typeof detail === 'string' ? detail : '');
      }
    };

    recordPlan(() => expect(index.earliestOrphanAt()).toBe(1));
    recordPlan(() =>
      expect(index.claimOrphans(100, 60 * 60 * 1_000)).toEqual([`${SANDBOX_ID}/orphan`])
    );

    expect(
      plans.every(detail => detail.includes('workspace_artifact_orphans_queued_at_object_key_idx'))
    ).toBe(true);
    expect(plans.some(detail => detail.includes('TEMP B-TREE'))).toBe(false);
    expect(
      plans.some(detail => /^SCAN workspace_artifact_orphans(?! USING COVERING)/i.test(detail))
    ).toBe(false);
  });
});

describe('workspace artifact orphan sweep', () => {
  const RESERVATION_PREFIX = 'workspace_artifact_reservation:';

  function insertOrphan(
    sqlite: DatabaseSync,
    objectKey: string,
    queuedAt: number,
    sizeBytes = 1
  ): void {
    sqlite
      .prepare(
        'INSERT INTO workspace_artifact_orphans (object_key, size_bytes, queued_at) VALUES (?, ?, ?)'
      )
      .run(objectKey, sizeBytes, queuedAt);
  }

  function setReservation(kv: Map<string, unknown>, objectKey: string, value: unknown): void {
    kv.set(`${RESERVATION_PREFIX}${objectKey}`, value);
  }

  function reservationKeys(kv: Map<string, unknown>): string[] {
    return [...kv.keys()]
      .filter(key => key.startsWith(RESERVATION_PREFIX))
      .map(key => key.slice(RESERVATION_PREFIX.length));
  }

  it('does no KV work when no orphan rows are due', async () => {
    const { index, counters, sqlite } = await sqliteFixture();
    const at = 10 * WORKSPACE_ARTIFACT_RESERVATION_TTL_MS;
    counters.kvReads = 0;
    counters.kvLists = 0;
    counters.kvDeletes = 0;

    expect(index.claimOrphans(100, at)).toEqual([]);
    expect(counters).toMatchObject({ kvReads: 0, kvLists: 0, kvDeletes: 0 });

    insertOrphan(sqlite, `${SANDBOX_ID}/future`, at);
    counters.kvReads = 0;
    counters.kvLists = 0;
    counters.kvDeletes = 0;
    expect(index.claimOrphans(100, at)).toEqual([]);
    expect(counters).toMatchObject({ kvReads: 0, kvLists: 0, kvDeletes: 0 });
  });

  it('scans reservations once and claims missing, expired, malformed, and legacy rows', async () => {
    const { index, kv, counters, sqlite } = await sqliteFixture();
    const at = 10 * WORKSPACE_ARTIFACT_RESERVATION_TTL_MS;
    const due = at - WORKSPACE_ARTIFACT_RESERVATION_TTL_MS;
    const keys = {
      missing: `${SANDBOX_ID}/missing`,
      expiredBoundary: `${SANDBOX_ID}/expired-boundary`,
      live: `${SANDBOX_ID}/live`,
      malformed: `${SANDBOX_ID}/malformed`,
      legacyExpired: `${SANDBOX_ID}/legacy-expired`,
      legacyLive: `${SANDBOX_ID}/legacy-live`,
      otherSandboxExpired: `${SANDBOX_ID}/other-sandbox-expired`,
    };
    Object.values(keys).forEach((objectKey, position) =>
      insertOrphan(sqlite, objectKey, due - 100 + position)
    );

    setReservation(kv, keys.expiredBoundary, {
      sandboxId: SANDBOX_ID,
      expiresAt: at,
      sizeBytes: 1,
    });
    setReservation(kv, keys.live, { sandboxId: SANDBOX_ID, expiresAt: at + 1, sizeBytes: 1 });
    setReservation(kv, keys.malformed, 'malformed');
    setReservation(kv, keys.legacyExpired, { sandboxId: SANDBOX_ID, expiresAt: at });
    setReservation(kv, keys.legacyLive, { sandboxId: SANDBOX_ID, expiresAt: at + 1 });
    setReservation(kv, keys.otherSandboxExpired, {
      sandboxId: 'sandbox-2',
      expiresAt: at,
      sizeBytes: 1,
    });
    const unrelatedExpired = `${SANDBOX_ID}/unrelated-expired`;
    const unrelatedMalformed = `${SANDBOX_ID}/unrelated-malformed`;
    setReservation(kv, unrelatedExpired, { sandboxId: SANDBOX_ID, expiresAt: at, sizeBytes: 1 });
    setReservation(kv, unrelatedMalformed, 'malformed');

    counters.kvReads = 0;
    counters.kvLists = 0;
    counters.kvDeletes = 0;

    expect(index.claimOrphans(100, at)).toEqual([
      keys.missing,
      keys.expiredBoundary,
      keys.malformed,
      keys.legacyExpired,
      keys.otherSandboxExpired,
    ]);
    expect(counters).toMatchObject({ kvReads: 0, kvLists: 1, kvDeletes: 4 });
    expect(reservationKeys(kv)).toEqual([
      keys.live,
      keys.legacyLive,
      unrelatedExpired,
      unrelatedMalformed,
    ]);
  });

  it('applies the caller limit before skipping live reservations', async () => {
    const { index, kv, counters, sqlite } = await sqliteFixture();
    const at = 10 * WORKSPACE_ARTIFACT_RESERVATION_TTL_MS;
    const due = at - WORKSPACE_ARTIFACT_RESERVATION_TTL_MS;
    const live = `${SANDBOX_ID}/live`;
    const expired = `${SANDBOX_ID}/expired`;
    const third = `${SANDBOX_ID}/third`;
    insertOrphan(sqlite, live, due - 2);
    insertOrphan(sqlite, expired, due - 1);
    insertOrphan(sqlite, third, due);
    setReservation(kv, live, { sandboxId: SANDBOX_ID, expiresAt: at + 1000, sizeBytes: 1 });
    setReservation(kv, expired, { sandboxId: SANDBOX_ID, expiresAt: at, sizeBytes: 1 });
    setReservation(kv, third, { sandboxId: SANDBOX_ID, expiresAt: at, sizeBytes: 1 });

    counters.kvReads = 0;
    counters.kvLists = 0;
    counters.kvDeletes = 0;

    expect(index.claimOrphans(2, at)).toEqual([expired]);
    expect(counters).toMatchObject({ kvReads: 0, kvLists: 1, kvDeletes: 1 });
    expect(reservationKeys(kv)).toEqual([live, third]);
  });

  it('removes only orphan rows on cleanup without extra KV deletes', async () => {
    const { index, kv, counters, sqlite } = await sqliteFixture();
    const at = 10 * WORKSPACE_ARTIFACT_RESERVATION_TTL_MS;
    const first = `${SANDBOX_ID}/first`;
    const second = `${SANDBOX_ID}/second`;
    const remaining = `${SANDBOX_ID}/remaining`;
    insertOrphan(sqlite, first, at);
    insertOrphan(sqlite, second, at);
    insertOrphan(sqlite, remaining, at);
    setReservation(kv, first, { sandboxId: SANDBOX_ID, expiresAt: at, sizeBytes: 1 });
    setReservation(kv, second, { sandboxId: SANDBOX_ID, expiresAt: at, sizeBytes: 1 });
    setReservation(kv, remaining, { sandboxId: SANDBOX_ID, expiresAt: at, sizeBytes: 1 });
    counters.kvDeletes = 0;

    index.removeOrphans([first, second]);
    expect(counters.kvDeletes).toBe(0);
    expect(
      sqlite.prepare('SELECT object_key FROM workspace_artifact_orphans ORDER BY object_key').all()
    ).toEqual([{ object_key: remaining }]);
    expect(reservationKeys(kv)).toEqual([first, second, remaining]);

    index.removeOrphans([]);
    expect(counters.kvDeletes).toBe(0);
  });

  it('retains orphan rows and schedules retry when bucket deletion fails', async () => {
    const { index, kv, counters, sqlite } = await sqliteFixture();
    const now = Date.now();
    const queuedAt = now - WORKSPACE_ARTIFACT_RESERVATION_TTL_MS - 10_000;
    const expired = `${SANDBOX_ID}/expired`;
    const missing = `${SANDBOX_ID}/missing`;
    const live = `${SANDBOX_ID}/live`;
    insertOrphan(sqlite, expired, queuedAt);
    insertOrphan(sqlite, missing, queuedAt + 1);
    insertOrphan(sqlite, live, queuedAt + 2);
    setReservation(kv, expired, { sandboxId: SANDBOX_ID, expiresAt: now - 10_000, sizeBytes: 1 });
    setReservation(kv, live, { sandboxId: SANDBOX_ID, expiresAt: now + 10_000, sizeBytes: 1 });
    const deletedBatches: string[][] = [];
    let failDelete = true;
    const bucket = {
      delete: async (keys: string[]) => {
        if (failDelete) throw new Error('bucket unavailable');
        deletedBatches.push(keys);
      },
    };
    let reschedules = 0;
    let queueDepth = 0;
    const rescheduleLookups: Array<number | null | undefined> = [];
    const platform = {
      sandboxId: SANDBOX_ID,
      env: () => ({ WORKSPACE_ARTIFACTS_BUCKET: bucket }),
      enqueue: async <T>(task: () => Promise<T>) => {
        queueDepth += 1;
        try {
          return await task();
        } finally {
          queueDepth -= 1;
        }
      },
      reschedule: async (_state?: unknown, prefetched?: Record<string, unknown>) => {
        expect(queueDepth).toBe(1);
        reschedules += 1;
        rescheduleLookups.push(
          prefetched?.workspaceArtifactEarliestOrphanAt as number | null | undefined
        );
      },
    } as unknown as Platform;
    const storage = { getAlarm: async () => null } as unknown as DurableObjectStorage;
    counters.kvDeletes = 0;

    await sweepWorkspaceArtifactOrphans(platform, storage, { artifacts: index });
    expect(reschedules).toBe(1);
    expect(rescheduleLookups).toEqual([queuedAt]);
    expect(deletedBatches).toEqual([]);
    expect(counters.kvDeletes).toBe(1);
    expect(
      sqlite.prepare('SELECT object_key FROM workspace_artifact_orphans ORDER BY queued_at').all()
    ).toEqual([{ object_key: expired }, { object_key: missing }, { object_key: live }]);
    expect(reservationKeys(kv)).toEqual([live]);

    failDelete = false;
    await sweepWorkspaceArtifactOrphans(platform, storage, { artifacts: index });
    expect(reschedules).toBe(2);
    expect(rescheduleLookups).toEqual([queuedAt, queuedAt + 2]);
    expect(deletedBatches).toEqual([[expired, missing]]);
    expect(counters.kvDeletes).toBe(1);
    expect(sqlite.prepare('SELECT object_key FROM workspace_artifact_orphans').all()).toEqual([
      { object_key: live },
    ]);
    expect(reservationKeys(kv)).toEqual([live]);
  });
});

describe('workspace artifact orphan sweep scheduling', () => {
  const identity = {
    sandboxId: SANDBOX_ID,
    allocationId: 'allocation-1',
    wrapperInstanceId: 'wrapper-1',
  };
  const allocationState = {
    kind: 'connected',
    allocationId: 'allocation-1',
    wrapperId: 'wrapper-1',
  };

  it('looks up the earliest orphan once per scheduling attempt and reuses it in reschedule', async () => {
    const { index, sqlite } = await sqliteFixture();
    sqlite
      .prepare(
        'INSERT INTO workspace_artifact_orphans (object_key, size_bytes, queued_at) VALUES (?, ?, ?)'
      )
      .run(`${SANDBOX_ID}/seed`, 1, 1);
    let earliestLookups = 0;
    const artifacts = {
      ...index,
      earliestOrphanAt: () => {
        earliestLookups += 1;
        return index.earliestOrphanAt();
      },
    };
    const reschedules: Array<{ prefetched: unknown }> = [];
    const platform = {
      sandboxId: SANDBOX_ID,
      env: () => ({ WORKSPACE_ARTIFACTS_BUCKET: {} }),
      enqueue: <T>(task: () => Promise<T>) => task(),
      reschedule: async (_state?: unknown, prefetched?: unknown) => {
        reschedules.push({ prefetched });
      },
    } as unknown as Platform;
    const storage = { getAlarm: async () => null } as unknown as DurableObjectStorage;
    const owners = {
      artifacts,
      allocation: { read: async () => allocationState as never },
    };

    const reserved = await reserveArtifactUpload(platform, storage, owners, identity, {
      relativePath: 'one.txt',
      sizeBytes: 5,
    });
    expect(reserved.status).toBe('ok');
    expect(earliestLookups).toBe(1);
    expect(reschedules).toEqual([{ prefetched: { workspaceArtifactEarliestOrphanAt: 1 } }]);
    if (reserved.status !== 'ok') throw new Error('reserve failed');

    expect(
      await commitArtifact(platform, storage, owners, identity, {
        relativePath: 'one.txt',
        objectKey: reserved.objectKey,
        contentHash: HASH_A,
        sizeBytes: 5,
        contentType: 'text/plain',
      })
    ).toEqual({ status: 'committed', revision: 1 });
    expect(earliestLookups).toBe(2);
    expect(reschedules).toEqual([
      { prefetched: { workspaceArtifactEarliestOrphanAt: 1 } },
      { prefetched: { workspaceArtifactEarliestOrphanAt: 1 } },
    ]);
  });

  it('keeps an earlier pending alarm and still looks up the earliest orphan once', async () => {
    const { index, sqlite } = await sqliteFixture();
    sqlite
      .prepare(
        'INSERT INTO workspace_artifact_orphans (object_key, size_bytes, queued_at) VALUES (?, ?, ?)'
      )
      .run(`${SANDBOX_ID}/seed`, 1, 1);
    let earliestLookups = 0;
    const artifacts = {
      ...index,
      earliestOrphanAt: () => {
        earliestLookups += 1;
        return index.earliestOrphanAt();
      },
    };
    let reschedules = 0;
    const platform = {
      sandboxId: SANDBOX_ID,
      env: () => ({ WORKSPACE_ARTIFACTS_BUCKET: {} }),
      enqueue: <T>(task: () => Promise<T>) => task(),
      reschedule: async () => {
        reschedules += 1;
      },
    } as unknown as Platform;
    const storage = {
      getAlarm: async () => Date.now() + 1_000,
    } as unknown as DurableObjectStorage;
    const owners = {
      artifacts,
      allocation: { read: async () => allocationState as never },
    };

    const reserved = await reserveArtifactUpload(platform, storage, owners, identity, {
      relativePath: 'one.txt',
      sizeBytes: 5,
    });
    expect(reserved.status).toBe('ok');
    expect(earliestLookups).toBe(1);
    expect(reschedules).toBe(0);
  });
});
