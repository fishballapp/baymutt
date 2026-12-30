import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { r2ErrorCode } from './r2-multipart';
import { createTestD1, fakeR2 } from './testing';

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

describe('fakeR2 ranged reads', () => {
  const readText = async (object: R2ObjectBody | null): Promise<string> => {
    if (object === null) throw new Error('expected R2ObjectBody, got null');
    return new Response(object.body).text();
  };

  it('returns null for missing keys regardless of range', async () => {
    const bucket = fakeR2();
    expect(await bucket.get('missing')).toBeNull();
    expect(await bucket.get('missing', { range: { offset: 0, length: 4 } })).toBeNull();
    expect(await bucket.get('missing', { range: { suffix: 4 } })).toBeNull();
  });

  it('slices offset+length, offset-only, length-only, and suffix ranges with full object size', async () => {
    const bucket = fakeR2({
      clip: { body: '0123456789', contentType: 'video/mp4' },
    });

    const bounded = await bucket.get('clip', { range: { offset: 2, length: 4 } });
    expect(bounded?.size).toBe(10);
    expect(bounded?.range).toEqual({ offset: 2, length: 4 });
    expect(await readText(bounded)).toBe('2345');

    const clamped = await bucket.get('clip', { range: { offset: 2, length: 999 } });
    expect(clamped?.size).toBe(10);
    expect(clamped?.range).toEqual({ offset: 2, length: 8 });
    expect(await readText(clamped)).toBe('23456789');

    const openEnded = await bucket.get('clip', { range: { offset: 4 } });
    expect(openEnded?.size).toBe(10);
    expect(openEnded?.range).toEqual({ offset: 4, length: 6 });
    expect(await readText(openEnded)).toBe('456789');

    const lengthOnly = await bucket.get('clip', { range: { length: 3 } });
    expect(lengthOnly?.size).toBe(10);
    expect(lengthOnly?.range).toEqual({ offset: 0, length: 3 });
    expect(await readText(lengthOnly)).toBe('012');

    const suffix = await bucket.get('clip', { range: { suffix: 3 } });
    expect(suffix?.size).toBe(10);
    expect(suffix?.range).toEqual({ offset: 7, length: 3 });
    expect(await readText(suffix)).toBe('789');

    const oversizedSuffix = await bucket.get('clip', { range: { suffix: 999 } });
    expect(oversizedSuffix?.size).toBe(10);
    expect(oversizedSuffix?.range).toEqual({ offset: 0, length: 10 });
    expect(await readText(oversizedSuffix)).toBe('0123456789');
  });

  it('throws R2 error (10039) on unsatisfiable ranges and ranged reads of 0-byte objects', async () => {
    const bucket = fakeR2({
      clip: { body: '0123456789', contentType: 'video/mp4' },
      empty: { body: '', contentType: 'video/mp4' },
    });

    const expect10039 = async (key: string, range: R2Range) => {
      try {
        await bucket.get(key, { range });
      } catch (error) {
        expect(r2ErrorCode(error)).toBe(10039);
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toContain('(10039)');
        return;
      }
      throw new Error(`expected 10039 for ${key} ${JSON.stringify(range)}`);
    };

    for (const invalidRange of [
      { offset: -1 },
      { offset: 10 },
      { offset: 20, length: 5 },
      { offset: 0, length: 0 },
      { offset: 0, length: -2 },
      { length: 0 },
      { suffix: 0 },
      { suffix: -3 },
    ] satisfies R2Range[]) {
      await expect10039('clip', invalidRange);
    }

    for (const range of [
      { offset: 0 },
      { offset: 0, length: 1 },
      { length: 1 },
      { suffix: 1 },
    ] satisfies R2Range[]) {
      await expect10039('empty', range);
    }
  });
});
