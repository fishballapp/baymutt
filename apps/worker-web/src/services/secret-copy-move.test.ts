/**
 * Migration 0010 (`secret_copy_move`) compatibility and end-to-end worker behavior:
 * seeds pre-0010 asks (including 0009 per-item skipped statuses and notes), applies migration 0010,
 * verifies every legacy row survives intact, and verifies new copy/move asks and direct endpoints
 * work alongside them.
 */
import type { DatabaseSync } from 'node:sqlite';
import { generateServiceAccountToken, serviceAccountKeyFromToken } from '@baymutt/keys';
import { tokenHash } from '@baymutt/keys/wire';
import { describe, expect, it } from 'vitest';
import { call, indexOf, ok, sealedOf, VAULT_PROOF } from '../test-store.ts';
import { keyLike, sealedLike, TEST_NOW, testWorld } from '../test-support.ts';

const NOW = TEST_NOW;
const HOUR = 60 * 60 * 1000;

const ORG = 'org-pre-0010';
const STAGING = '10000000-0000-4000-8000-000000000010';
const PRODUCTION = '10000000-0000-4000-8000-000000000011';
const LEGACY_APPROVED_ASK = '20000000-0000-4000-8000-000000000001';
const LEGACY_PENDING_ASK = '20000000-0000-4000-8000-000000000002';

const BY_OWNER = JSON.stringify({ kind: 'owner', id: 'acct-1', name: 'Owner' });
const VAULT_PROOF_HASH = await tokenHash(VAULT_PROOF);

const insert = (db: DatabaseSync, table: string, rows: ReadonlyArray<Record<string, unknown>>) => {
  for (const row of rows) {
    const columns = Object.keys(row);
    db.prepare(
      `INSERT INTO "${table}" (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
    ).run(...(Object.values(row) as (string | number | null)[]));
  }
};

const keyOf = async () => serviceAccountKeyFromToken(generateServiceAccountToken());

const migratedWorld = async () => {
  const account = await keyOf();
  const login = await keyOf();
  const skipNote = sealedLike('legacy-skip-note', 80);
  const proposedValue = sealedLike('legacy-proposed', 96);
  const sealedHint = sealedLike('legacy-hint', 96);

  const seed = (db: DatabaseSync) => {
    db.exec(`
      INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt)
        VALUES ('u1', 'Owner', 'u1@example.test', 1, 'now', 'now');
      INSERT INTO organization (id, name, slug, createdAt) VALUES ('${ORG}', 'Pre', 'pre', 'now');
      INSERT INTO member (id, organizationId, userId, role, createdAt)
        VALUES ('m1', '${ORG}', 'u1', 'owner', 'now');
    `);
    insert(db, 'store_account', [
      {
        id: 'acct-1',
        user_id: 'u1',
        name: 'Owner',
        public_key: account.publicKey,
        encrypted_private_key: sealedLike('sk'),
        recovery_wrapped_dek: sealedLike('dek'),
        vault_proof_hash: VAULT_PROOF_HASH,
        created_at: NOW - 24 * HOUR,
      },
    ]);
    insert(db, 'environment', [
      {
        id: STAGING,
        org_id: ORG,
        name: indexOf(ORG, 'app/staging'),
        sealed_name: sealedOf('app/staging'),
        public_key: keyLike('s'),
        key_version: 1,
        created_by: BY_OWNER,
        created_at: NOW - 20 * HOUR,
      },
      {
        id: PRODUCTION,
        org_id: ORG,
        name: indexOf(ORG, 'app/production'),
        sealed_name: sealedOf('app/production'),
        public_key: keyLike('p'),
        key_version: 1,
        created_by: BY_OWNER,
        created_at: NOW - 20 * HOUR,
      },
    ]);
    insert(db, 'member_wrap', [
      {
        environment_id: STAGING,
        account_id: 'acct-1',
        wrap: sealedLike('wrap-s'),
        proof: sealedLike('proof-s'),
        key_version: 1,
        created_at: NOW - 20 * HOUR,
      },
      {
        environment_id: PRODUCTION,
        account_id: 'acct-1',
        wrap: sealedLike('wrap-p'),
        proof: sealedLike('proof-p'),
        key_version: 1,
        created_at: NOW - 20 * HOUR,
      },
    ]);
    insert(db, 'credential', [
      {
        id: login.credentialId,
        account_id: 'acct-1',
        name: 'laptop',
        public_key: login.publicKey,
        bearer_hash: login.bearerHash,
        endorsement: sealedLike('endorsement', 100),
        created_at: NOW - 10 * HOUR,
      },
    ]);
    insert(
      db,
      'names_key_wrap',
      ['acct-1', login.credentialId].map(reader_id => ({
        org_id: ORG,
        reader_id,
        wrap: sealedLike(`names-${reader_id}`, 80),
        created_at: NOW - 10 * HOUR,
      })),
    );
    insert(db, 'secret', [
      {
        environment_id: STAGING,
        name: indexOf(STAGING, 'EXISTING'),
        sealed_name: sealedOf('EXISTING'),
        current_version: 1,
        latest_version: 1,
        updated_at: NOW - 2 * HOUR,
        updated_by: BY_OWNER,
        write_id: 'w-existing',
      },
    ]);
    insert(db, 'secret_version', [
      {
        environment_id: STAGING,
        name: indexOf(STAGING, 'EXISTING'),
        version: 1,
        key_version: 1,
        ciphertext: sealedLike('existing-v1', 96),
        created_by: BY_OWNER,
        created_at: NOW - 2 * HOUR,
      },
    ]);

    // Pre-0010 asks: one already approved with a skipped item + 0009 note, and one still pending.
    insert(db, 'ask', [
      {
        id: LEGACY_APPROVED_ASK,
        org_id: ORG,
        credential_id: login.credentialId,
        reason: 'earlier setup',
        created_at: NOW - 2 * HOUR,
      },
      {
        id: LEGACY_PENDING_ASK,
        org_id: ORG,
        credential_id: login.credentialId,
        reason: 'waiting across deploy',
        created_at: NOW - 10 * 60 * 1000,
      },
    ]);
    insert(db, 'ask_step', [
      {
        ask_id: LEGACY_APPROVED_ASK,
        position: 0,
        type: 'secrets',
        status: 'approved',
        resolved_at: NOW - HOUR,
        answer_id: 'ans-legacy-0',
      },
      {
        ask_id: LEGACY_PENDING_ASK,
        position: 0,
        type: 'secrets',
        status: 'pending',
      },
    ]);
    insert(db, 'ask_item', [
      {
        ask_id: LEGACY_APPROVED_ASK,
        step_position: 0,
        position: 0,
        op: 'generate',
        environment_id: STAGING,
        secret_name: indexOf(STAGING, 'EXISTING'),
        secret_sealed_name: sealedOf('EXISTING'),
        status: 'approved',
        note: null,
      },
      {
        ask_id: LEGACY_APPROVED_ASK,
        step_position: 0,
        position: 1,
        op: 'set',
        environment_id: PRODUCTION,
        secret_name: indexOf(PRODUCTION, 'SKIPPED_OLD'),
        secret_sealed_name: sealedOf('SKIPPED_OLD'),
        status: 'skipped',
        note: skipNote,
      },
      {
        ask_id: LEGACY_PENDING_ASK,
        step_position: 0,
        position: 0,
        op: 'set',
        environment_id: STAGING,
        secret_name: indexOf(STAGING, 'PENDING_SET'),
        secret_sealed_name: sealedOf('PENDING_SET'),
        proposed_value: proposedValue,
      },
      {
        ask_id: LEGACY_PENDING_ASK,
        step_position: 0,
        position: 1,
        op: 'paste',
        environment_id: STAGING,
        secret_name: indexOf(STAGING, 'PENDING_PASTE'),
        secret_sealed_name: sealedOf('PENDING_PASTE'),
        sealed_hint: sealedHint,
      },
    ]);
  };

  const w = testWorld({ legacy: { before: '0010', seed } });
  const owner = { ...w.signIn('u1'), 'x-baymutt-vault-proof': VAULT_PROOF };
  const loginHeaders = { authorization: `Bearer ${login.bearer}` };
  return { w, owner, loginHeaders, skipNote, proposedValue, sealedHint };
};

describe('migration 0010 (secret copy and move)', () => {
  it('preserves pre-0010 ask items, statuses, notes, proposed values, and hints', async () => {
    const { w, owner, skipNote, proposedValue, sealedHint } = await migratedWorld();

    const approvedAsk = await ok<{
      steps: Array<{
        status: string;
        items: Array<{ item: number; op: string; isSkipped: boolean; note: string | null }>;
      }>;
    }>(w, 'GET', `/asks/${LEGACY_APPROVED_ASK}`, owner);
    expect(approvedAsk.steps[0]).toMatchObject({
      status: 'approved',
      items: [
        { item: 0, op: 'generate', isSkipped: false, note: null },
        { item: 1, op: 'set', isSkipped: true, note: skipNote },
      ],
    });

    const pendingAsk = await ok<{
      steps: Array<{
        status: string;
        items: Array<{
          item: number;
          op: string;
          nextVersion: number;
          keyVersion: number;
          value?: string | null;
          sealedHint?: string | null;
        }>;
      }>;
    }>(w, 'GET', `/asks/${LEGACY_PENDING_ASK}`, owner);
    expect(pendingAsk.steps[0]).toMatchObject({
      status: 'pending',
      items: [
        { item: 0, op: 'set', nextVersion: 1, keyVersion: 1, value: proposedValue },
        { item: 1, op: 'paste', nextVersion: 1, keyVersion: 1, sealedHint },
      ],
    });

    // Approving the pre-0010 pending ask works normally after migration.
    expect(
      await call(w, 'POST', `/asks/${LEGACY_PENDING_ASK}/steps/0/approve`, owner, {
        type: 'secrets',
        values: [
          { item: 0, version: 1, keyVersion: 1, ciphertext: sealedLike('set-v1', 96) },
          { item: 1, version: 1, keyVersion: 1, ciphertext: sealedLike('paste-v1', 96) },
        ],
      }),
    ).toMatchObject({ status: 200, body: { steps: [{ status: 'approved' }] } });

    // Legacy rows have NULL source/overwrite columns, and CHECK constraints guard the invariant.
    const legacyRow = w.sqlite
      .prepare(
        'SELECT source_environment_id, source_secret_name, source_secret_sealed_name, overwrite FROM ask_item WHERE ask_id = ? AND position = 0',
      )
      .get(LEGACY_APPROVED_ASK);
    expect(legacyRow).toEqual({
      source_environment_id: null,
      source_secret_name: null,
      source_secret_sealed_name: null,
      overwrite: null,
    });
    expect(() =>
      w.sqlite
        .prepare(
          `INSERT INTO ask_item (ask_id, step_position, position, op, environment_id, secret_name)
           VALUES (?, 0, 99, 'copy', ?, ?)`,
        )
        .run(LEGACY_APPROVED_ASK, PRODUCTION, indexOf(PRODUCTION, 'BAD')),
    ).toThrow(/CHECK constraint failed/);
  });

  it('supports new copy/move asks and direct copy/move endpoints alongside migrated rows', async () => {
    const { w, owner, loginHeaders } = await migratedWorld();

    // New copy/move ask created by the migrated login over the migrated secret.
    const askId = crypto.randomUUID();
    const created = await ok<{
      id: string;
      steps: Array<{
        items: Array<{
          item: number;
          op: string;
          nextVersion: number;
          keyVersion: number;
          sourceCurrentVersion: number;
          overwrite: boolean;
        }>;
      }>;
    }>(
      w,
      'POST',
      '/asks',
      loginHeaders,
      {
        id: askId,
        orgId: ORG,
        reason: 'promote secret to production',
        steps: [
          {
            type: 'secrets',
            items: [
              {
                op: 'move',
                environmentId: PRODUCTION,
                name: indexOf(PRODUCTION, 'EXISTING'),
                sealedName: sealedOf('EXISTING'),
                sourceEnvironmentId: STAGING,
                sourceName: indexOf(STAGING, 'EXISTING'),
                sourceSealedName: sealedOf('EXISTING'),
                overwrite: false,
              },
            ],
          },
        ],
      },
      201,
    );
    expect(created.steps[0]?.items).toMatchObject([
      {
        item: 0,
        op: 'move',
        nextVersion: 1,
        keyVersion: 1,
        sourceCurrentVersion: 1,
        overwrite: false,
      },
    ]);

    expect(
      await call(w, 'POST', `/asks/${askId}/steps/0/approve`, owner, {
        type: 'secrets',
        values: [
          {
            item: 0,
            version: 1,
            keyVersion: 1,
            ciphertext: sealedLike('promoted-v1', 96),
            sourceVersion: 1,
          },
        ],
      }),
    ).toMatchObject({ status: 200, body: { steps: [{ status: 'approved' }] } });

    // Direct copy from production back into staging (reviving the binned EXISTING at v2).
    expect(
      await call(
        w,
        'POST',
        `/environments/${PRODUCTION}/secrets/${indexOf(PRODUCTION, 'EXISTING')}/copy`,
        owner,
        {
          sourceVersion: 1,
          targetEnvironmentId: STAGING,
          targetName: indexOf(STAGING, 'EXISTING'),
          version: 2,
          keyVersion: 1,
          ciphertext: sealedLike('copied-back-v2', 96),
          overwrite: false,
        },
      ),
    ).toMatchObject({
      status: 200,
      body: {
        name: indexOf(STAGING, 'EXISTING'),
        currentVersion: 2,
        latestVersion: 2,
        purgeAt: null,
      },
    });
  });
});
