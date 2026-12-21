import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createTestD1 } from './testing';

const testD1 = () => {
  const migrationsDir = mkdtempSync(join(tmpdir(), 'test-d1-'));
  onTestFinished(() => rmSync(migrationsDir, { recursive: true, force: true }));
  writeFileSync(join(migrationsDir, '0001_t.sql'), 'CREATE TABLE t (n INTEGER NOT NULL);');
  return createTestD1({ migrationsDir });
};

describe('createTestD1', () => {
  it('runs each batch as one unit, as D1 does: two at once neither interleave nor fail', async () => {
    const { d1, sqlite } = testD1();
    const insert = (n: number) => d1.prepare('INSERT INTO t (n) VALUES (?) RETURNING n').bind(n);
    const [first, second] = await Promise.all([
      d1.batch([insert(1), insert(2)]),
      d1.batch([insert(3), insert(4)]),
    ]);
    expect(first.map(r => r.results)).toEqual([[{ n: 1 }], [{ n: 2 }]]);
    expect(second.map(r => r.results)).toEqual([[{ n: 3 }], [{ n: 4 }]]);
    expect(sqlite.prepare('SELECT n FROM t ORDER BY rowid').all()).toEqual([
      { n: 1 },
      { n: 2 },
      { n: 3 },
      { n: 4 },
    ]);
  });

  it('rolls a failing batch back whole', async () => {
    const { d1, sqlite } = testD1();
    const ok = d1.prepare('INSERT INTO t (n) VALUES (1)');
    const bad = d1.prepare('INSERT INTO t (n) VALUES (NULL)');
    await expect(d1.batch([ok, bad])).rejects.toThrow(/NOT NULL constraint failed/);
    expect(sqlite.prepare('SELECT COUNT(*) AS c FROM t').get()).toEqual({ c: 0 });
  });

  it('loses the reply of a batch that committed, once, when afterBatch throws', async () => {
    const { d1, sqlite, afterBatch } = testD1();
    afterBatch(/INSERT INTO t/, () => {
      throw new Error('reply lost');
    });
    const insert = (n: number) => d1.prepare('INSERT INTO t (n) VALUES (?)').bind(n);

    await expect(d1.batch([insert(1)])).rejects.toThrow('reply lost');
    await d1.batch([insert(2)]);

    expect(sqlite.prepare('SELECT n FROM t ORDER BY rowid').all()).toEqual([{ n: 1 }, { n: 2 }]);
  });

  it('enforces D1 compound SELECT limit of 5 terms natively via SQLite limits', async () => {
    const { d1 } = testD1();

    const fiveTerms = await d1
      .prepare(
        'SELECT 1 AS n UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5',
      )
      .all();
    expect(fiveTerms.results).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }, { n: 5 }]);

    await expect(
      d1
        .prepare(
          'SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5 UNION ALL SELECT 6',
        )
        .all(),
    ).rejects.toThrow(/too many terms in compound SELECT/);
    await expect(
      d1
        .prepare(
          'SELECT 1 UNION SELECT 2 INTERSECT SELECT 3 EXCEPT SELECT 4 UNION ALL SELECT 5 UNION SELECT 6',
        )
        .first(),
    ).rejects.toThrow(/too many terms in compound SELECT/);

    // Independent CTE scopes, comments, and quoted literals do not add up across chains.
    const scopedAndQuoted = await d1
      .prepare(
        `WITH a AS (SELECT 1 AS n UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5),
              b AS (SELECT 6 AS n UNION ALL SELECT 7 UNION ALL SELECT 8 UNION ALL SELECT 9 UNION ALL SELECT 10)
         -- UNION ALL SELECT 99 UNION ALL SELECT 100
         /* UNION INTERSECT EXCEPT UNION ALL UNION */
         SELECT n, 'UNION ''UNION'' INTERSECT EXCEPT UNION ALL UNION' AS "UNION"
           FROM a
         UNION ALL
         SELECT n, 'ok' FROM b`,
      )
      .all();
    expect(scopedAndQuoted.results).toHaveLength(10);
  });

  it('rejects migrations with more than 5 compound SELECT terms or statements over 100 KB', () => {
    const compoundDir = mkdtempSync(join(tmpdir(), 'test-d1-compound-'));
    onTestFinished(() => rmSync(compoundDir, { recursive: true, force: true }));
    writeFileSync(
      join(compoundDir, '0001_bad_view.sql'),
      'CREATE VIEW v AS SELECT 1 AS n UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5 UNION ALL SELECT 6;',
    );
    expect(() => createTestD1({ migrationsDir: compoundDir })).toThrow(
      /too many terms in compound SELECT/,
    );

    const oversizedDir = mkdtempSync(join(tmpdir(), 'test-d1-oversized-'));
    onTestFinished(() => rmSync(oversizedDir, { recursive: true, force: true }));
    writeFileSync(join(oversizedDir, '0001_oversized.sql'), `SELECT '${'a'.repeat(100_000)}';`);
    expect(() => createTestD1({ migrationsDir: oversizedDir })).toThrow(/string or blob too big/);
  });

  it('enforces D1 bound-parameter (100) and per-statement SQL byte-length (100 KB) limits', async () => {
    const { d1 } = testD1();
    const placeholders = Array.from({ length: 101 }, () => '?').join(', ');
    const params = Array.from({ length: 101 }, (_, index) => index);
    await expect(
      d1
        .prepare(`SELECT 1 WHERE 1 IN (${placeholders})`)
        .bind(...params)
        .all(),
    ).rejects.toThrow(/too many SQL variables/);

    await expect(d1.prepare('SELECT ?101').bind(1).all()).rejects.toThrow(
      /variable number must be between \?1 and \?100/,
    );

    await expect(d1.prepare(`SELECT '${'a'.repeat(100_000)}'`).all()).rejects.toThrow(
      /string or blob too big/,
    );

    // Multi-statement scripts over 100 KB total pass as long as each individual statement fits.
    const multiStatementScript = Array.from(
      { length: 6_500 },
      (_, index) => `SELECT ${index} AS n;`,
    ).join('\n');
    expect(multiStatementScript.length).toBeGreaterThan(100_000);
    await expect(d1.exec(multiStatementScript)).resolves.toMatchObject({ count: 0 });
  });
});
