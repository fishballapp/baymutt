/**
 * 0.11.0 compatibility after migration 0008: historical `plan.*` activity entries still decode,
 * and `GET /environments` + `/bundle` keep the response shapes a 0.11.0 CLI and plugin decode.
 */
import type { DatabaseSync } from 'node:sqlite';
import { generateServiceAccountToken, serviceAccountKeyFromToken } from '@baymutt/keys';
import { tokenHash } from '@baymutt/keys/wire';
import { json } from '@internal/effect-worker/testing';
import { describe, expect, it } from 'vitest';
import { indexOf, sealedOf, VAULT_PROOF } from '../test-store.ts';
import { keyLike, sealedLike, TEST_NOW, testWorld } from '../test-support.ts';

const NOW = TEST_NOW;
const HOUR = 60 * 60 * 1000;

const ORG = 'org-one';
const PRODUCTION = '10000000-0000-4000-8000-000000000001';

const BY_OWNER = JSON.stringify({ kind: 'owner', id: 'a', name: 'u' });

const insert = (db: DatabaseSync, table: string, rows: ReadonlyArray<Record<string, unknown>>) => {
  for (const row of rows) {
    const columns = Object.keys(row);
    db.prepare(
      `INSERT INTO "${table}" (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
    ).run(...(Object.values(row) as (string | number | null)[]));
  }
};

const keyOf = async () => serviceAccountKeyFromToken(generateServiceAccountToken());

/** A store seeded at 0007 with one reader key and 0.11.0 activity entries. */
const seed = async () => {
  const account = await keyOf();
  const login = await keyOf();
  const reader = await keyOf();
  const keys = { account, login, reader };

  const run = (db: DatabaseSync) => {
    db.exec(`
      INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt)
        VALUES ('u', 'u', 'u@example.test', 1, 'now', 'now');
      INSERT INTO organization (id, name, slug, createdAt) VALUES ('${ORG}', 'One', 'one', 'now');
      INSERT INTO member (id, organizationId, userId, role, createdAt)
        VALUES ('m', '${ORG}', 'u', 'owner', 'now');
    `);
    insert(db, 'store_account', [
      {
        id: 'a',
        user_id: 'u',
        name: 'u',
        public_key: account.publicKey,
        encrypted_private_key: sealedLike('sk'),
        recovery_wrapped_dek: sealedLike('dek'),
        vault_proof_hash: VAULT_PROOF_HASH,
        created_at: NOW - 30 * 24 * HOUR,
      },
    ]);
    insert(db, 'environment', [
      {
        id: PRODUCTION,
        org_id: ORG,
        name: indexOf(ORG, 'app/production'),
        sealed_name: sealedOf('app/production'),
        public_key: keyLike('p'),
        key_version: 1,
        created_by: BY_OWNER,
        created_at: NOW - 20 * 24 * HOUR,
      },
    ]);
    const credential = (
      key: Awaited<ReturnType<typeof keyOf>>,
      name: string,
      isLogin: boolean,
    ) => ({
      id: key.credentialId,
      account_id: 'a',
      name,
      description: isLogin ? null : `why ${name}`,
      public_key: key.publicKey,
      bearer_hash: key.bearerHash,
      parent_id: isLogin ? null : login.credentialId,
      endorsement: isLogin ? sealedLike('endorsement', 100) : null,
      key_voucher_owner: isLogin ? null : sealedLike('to-owner', 100),
      key_voucher_maker: isLogin ? null : sealedLike('to-maker', 100),
      account_voucher: isLogin ? null : sealedLike('account', 100),
      created_at: NOW - 6 * HOUR,
      intent: isLogin ? null : 'agent',
      org_id: isLogin ? null : ORG,
    });
    insert(db, 'credential', [
      credential(login, 'laptop', true),
      credential(reader, 'reader', false),
    ]);
    insert(db, 'environment_grant', [
      {
        environment_id: PRODUCTION,
        credential_id: reader.credentialId,
        read_wrap: sealedLike('reader-wrap', 120),
        key_proof: sealedLike('reader-proof', 100),
        key_version: 1,
        created_at: NOW - 5 * HOUR,
      },
    ]);
    insert(
      db,
      'names_key_wrap',
      ['a', login.credentialId, reader.credentialId].map(reader_id => ({
        org_id: ORG,
        reader_id,
        wrap: sealedLike(`names-${reader_id}`, 80),
        created_at: NOW - 6 * HOUR,
      })),
    );
    insert(db, 'secret', [
      {
        environment_id: PRODUCTION,
        name: indexOf(PRODUCTION, 'API_KEY'),
        sealed_name: sealedOf('API_KEY'),
        current_version: 2,
        latest_version: 2,
        updated_at: NOW - HOUR,
        updated_by: BY_OWNER,
        write_id: 'w1',
      },
    ]);
    insert(
      db,
      'secret_version',
      [1, 2].map(version => ({
        environment_id: PRODUCTION,
        name: indexOf(PRODUCTION, 'API_KEY'),
        version,
        key_version: 1,
        ciphertext: sealedLike(`api-key-v${version}`, 96),
        created_by: BY_OWNER,
        created_at: NOW - (3 - version) * HOUR,
      })),
    );

    // What 0.11.0 logged about asks, beside what this release still logs.
    insert(
      db,
      'activity_event',
      (['plan.create', 'step.approve', 'plan.cancel'] as const).map((action, at) => ({
        id: `01J00000000000000000000${at}`,
        org_id: ORG,
        at: NOW - HOUR + at,
        actor: JSON.stringify({ kind: 'credential', id: login.credentialId, name: 'laptop' }),
        action,
        detail: action === 'step.approve' ? 'step 1: secrets' : 'set up the preview',
      })),
    );
  };

  return { legacy: { before: '0008', seed: run }, keys };
};

const VAULT_PROOF_HASH = await tokenHash(VAULT_PROOF);

/** A store seeded at 0007, migrated to now, and the Worker over it. */
const migrated = async () => {
  const { legacy, keys } = await seed();
  const world = testWorld({ legacy });
  const owner = { ...world.signIn('u'), 'x-baymutt-vault-proof': VAULT_PROOF };
  const get = async (path: string, headers: Record<string, string>) =>
    json(await world.api(`/api/v1${path}`, { headers }));
  return { keys, owner, get };
};

describe('migration 0008', () => {
  it('reads the activity 0.11.0 logged as it was written', async () => {
    const { owner, get } = await migrated();
    const answer = await get(`/activity?orgId=${ORG}`, owner);
    expect(answer.status).toBe(200);
    expect(
      (answer.body as { events: Array<{ action: string; detail: string }> }).events.map(
        ({ action, detail }) => ({ action, detail }),
      ),
    ).toEqual([
      { action: 'plan.cancel', detail: 'set up the preview' },
      { action: 'step.approve', detail: 'step 1: secrets' },
      { action: 'plan.create', detail: 'set up the preview' },
    ]);
  });

  // A 0.11.0 CLI or plugin loads with `GET /environments` and the bundle, and decodes both whole:
  // their shapes are pinned here as that release reads them.
  it('loads for a key as it did, in the shapes a 0.11.0 CLI and plugin decode', async () => {
    const { keys, get } = await migrated();
    const asReader = { authorization: `Bearer ${keys.reader.bearer}` };
    expect(await get('/environments', asReader)).toEqual({
      status: 200,
      body: {
        environments: [
          {
            id: PRODUCTION,
            orgId: ORG,
            orgSlug: 'one',
            name: indexOf(ORG, 'app/production'),
            sealedName: sealedOf('app/production'),
            publicKey: keyLike('p'),
            keyVersion: 1,
            keyProof: sealedLike('reader-proof', 100),
            secretCount: 1,
            createdAt: NOW - 20 * 24 * HOUR,
            createdBy: { kind: 'owner', id: 'a', name: 'u' },
            canRead: true,
            canWrite: false,
          },
        ],
        namesKeys: [{ orgId: ORG, wrap: sealedLike(`names-${keys.reader.credentialId}`, 80) }],
      },
    });
    expect(await get(`/environments/${PRODUCTION}/bundle`, asReader)).toEqual({
      status: 200,
      body: {
        environment: {
          id: PRODUCTION,
          name: indexOf(ORG, 'app/production'),
          sealedName: sealedOf('app/production'),
          publicKey: keyLike('p'),
          keyVersion: 1,
        },
        wrap: sealedLike('reader-wrap', 120),
        readerId: keys.reader.credentialId,
        secrets: [
          {
            name: indexOf(PRODUCTION, 'API_KEY'),
            sealedName: sealedOf('API_KEY'),
            version: 2,
            keyVersion: 1,
            ciphertext: sealedLike('api-key-v2', 96),
          },
        ],
      },
    });
  });
});
