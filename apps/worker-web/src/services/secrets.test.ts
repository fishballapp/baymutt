/** Values as ciphertext: the owner's versioned writes and soft deletes, and a key's loads. */
import { tokenHash } from '@baymutt/keys/wire';
import { describe, expect, it } from 'vitest';
import { call, indexOf, ok, type StoreWorld, sealedOf, storeWorld } from '../test-store.ts';
import { keyLike, sealedLike } from '../test-support.ts';

const setup = async () => {
  const world = await storeWorld();
  const environmentId = await world.environment('app/production');
  const login = await world.pair('laptop');
  const reader = await world.serviceAccount([environmentId], {
    name: 'reader',
    maker: login,
  });
  const apiKey = world.secretName(environmentId, 'API_KEY');
  return { ...world, environmentId, login, reader, apiKey };
};

describe('writing', () => {
  it('is the owner’s alone: a key that reads and a CLI login are told to ask in an ask', async () => {
    const { w, environmentId, reader, login, write, apiKey } = await setup();

    for (const headers of [reader.headers, login.headers]) {
      const refused = await write(environmentId, 'API_KEY', 1, headers);
      expect(refused).toMatchObject({ status: 403, body: { code: 'OwnerRequiredError' } });
      expect(JSON.stringify(refused.body)).toContain('`secrets` step');
    }
    expect(await write(environmentId, 'API_KEY', 1)).toMatchObject({
      status: 200,
      body: {
        name: apiKey,
        sealedName: sealedOf('API_KEY'),
        currentVersion: 1,
        latestVersion: 1,
        size: 72,
        updatedBy: { kind: 'owner' },
      },
    });
    // A key that reads lists names and versions, which carry no value.
    expect(
      await call(w, 'GET', `/environments/${environmentId}/secrets`, reader.headers),
    ).toMatchObject({
      status: 200,
      body: { secrets: [{ name: apiKey, sealedName: sealedOf('API_KEY'), currentVersion: 1 }] },
    });
  });

  it('adds a version each time and keeps every one, and its sealed name is the first write’s', async () => {
    const { w, owner, environmentId, write, apiKey } = await setup();
    await write(environmentId, 'API_KEY', 1);

    // A later write's sealed name is ignored: the name is the one the store already filed.
    expect(
      await call(w, 'PUT', `/environments/${environmentId}/secrets/${apiKey}`, owner, {
        version: 2,
        keyVersion: 1,
        ciphertext: sealedLike('API_KEY-v2', 96),
        sealedName: sealedOf('SOMETHING_ELSE'),
      }),
    ).toMatchObject({
      status: 200,
      body: {
        currentVersion: 2,
        latestVersion: 2,
        sealedName: sealedOf('API_KEY'),
        updatedBy: { kind: 'owner' },
      },
    });
    expect(
      await call(w, 'GET', `/environments/${environmentId}/secrets/${apiKey}/versions`, owner),
    ).toMatchObject({
      status: 200,
      body: {
        versions: [
          { version: 2, isCurrent: true, createdBy: { kind: 'owner' } },
          { version: 1, isCurrent: false, createdBy: { kind: 'owner' } },
        ],
      },
    });
    expect(
      w.sqlite.prepare('SELECT version, ciphertext FROM secret_version ORDER BY version').all(),
    ).toEqual([
      { version: 1, ciphertext: sealedLike('API_KEY-v1', 96) },
      { version: 2, ciphertext: sealedLike('API_KEY-v2', 96) },
    ]);
  });

  it('files a new name under its index with its sealed name, and refuses one without', async () => {
    const { w, owner, environmentId } = await setup();
    const value = { version: 1, keyVersion: 1, ciphertext: sealedLike('x', 96) };

    // A plain name, or an index with no sealed name: the store would hold a name it can read, or
    // one nobody can.
    for (const [name, body] of [
      ['API_KEY', { ...value, sealedName: sealedOf('API_KEY') }],
      [indexOf(environmentId, 'API_KEY'), value],
    ] as const) {
      expect(
        await call(w, 'PUT', `/environments/${environmentId}/secrets/${name}`, owner, body),
      ).toMatchObject({ status: 400, body: { code: 'InvalidRequestError' } });
    }
    expect(w.sqlite.prepare('SELECT COUNT(*) AS n FROM secret').get()).toEqual({ n: 0 });
  });

  it('refuses a version that is not one above the latest, saying which slot to seal for', async () => {
    const { w, environmentId, write } = await setup();

    expect(await write(environmentId, 'API_KEY', 2)).toMatchObject({
      status: 409,
      body: { code: 'VersionConflictError', latestVersion: 0, keyVersion: 1 },
    });
    await write(environmentId, 'API_KEY', 1);
    for (const version of [1, 3]) {
      expect(await write(environmentId, 'API_KEY', version)).toMatchObject({
        status: 409,
        body: { code: 'VersionConflictError', latestVersion: 1 },
      });
    }
    expect(w.sqlite.prepare('SELECT COUNT(*) AS versions FROM secret_version').get()).toEqual({
      versions: 1,
    });
  });

  it('refuses a value sealed under a key version the environment no longer has', async () => {
    const { w, owner, environmentId, apiKey } = await setup();

    expect(
      await call(w, 'PUT', `/environments/${environmentId}/secrets/${apiKey}`, owner, {
        version: 1,
        keyVersion: 2,
        ciphertext: sealedLike('x', 96),
        sealedName: sealedOf('API_KEY'),
      }),
    ).toMatchObject({ status: 409, body: { code: 'VersionConflictError', keyVersion: 1 } });
  });

  it('gives one of two writers of the same version the slot and the other a conflict', async () => {
    const { w, environmentId, write } = await setup();
    await write(environmentId, 'API_KEY', 1);
    // The other writer lands between this request's checks and its batch.
    w.beforeStatement(/INSERT INTO secret\b/, () => {
      w.sqlite.exec(
        `UPDATE secret SET latest_version = 2, current_version = 2, write_id = 'other'`,
      );
      w.sqlite.exec(
        `INSERT INTO secret_version SELECT environment_id, name, 2, key_version, 'b3RoZXI=', created_by, created_at FROM secret_version`,
      );
    });

    expect(await write(environmentId, 'API_KEY', 2)).toMatchObject({
      status: 409,
      body: { code: 'VersionConflictError', latestVersion: 2 },
    });
    expect(
      w.sqlite.prepare('SELECT ciphertext FROM secret_version WHERE version = 2').all(),
    ).toEqual([{ ciphertext: 'b3RoZXI=' }]);
    expect(
      w.sqlite
        .prepare("SELECT COUNT(*) AS logged FROM activity_event WHERE action = 'secret.write'")
        .get(),
    ).toEqual({ logged: 1 });
  });

  it('refuses a stored name of the wrong shape, and a value over the limit', async () => {
    const { w, owner, environmentId, apiKey } = await setup();

    expect(
      await call(w, 'PUT', `/environments/${environmentId}/secrets/not.a.name`, owner, {
        version: 1,
        keyVersion: 1,
        ciphertext: sealedLike('x'),
      }),
    ).toMatchObject({ status: 400, body: { code: 'InvalidRequestError' } });
    expect(
      await call(w, 'PUT', `/environments/${environmentId}/secrets/${apiKey}`, owner, {
        version: 1,
        keyVersion: 1,
        ciphertext: 'A'.repeat(87_468),
        sealedName: sealedOf('API_KEY'),
      }),
    ).toMatchObject({ status: 400, body: { code: 'InvalidRequestError' } });
  });
});

describe('loading', () => {
  it('answers every current value as ciphertext with the caller’s own wrap', async () => {
    const { w, owner, orgId, environmentId, reader, write, secretName } = await setup();
    await write(environmentId, 'B_KEY', 1);
    await write(environmentId, 'A_KEY', 1);
    await write(environmentId, 'A_KEY', 2);
    const environment = {
      id: environmentId,
      name: indexOf(orgId, 'app/production'),
      sealedName: sealedOf('app/production'),
      publicKey: keyLike('p'),
      keyVersion: 1,
    };
    const secrets = [
      {
        name: secretName(environmentId, 'A_KEY'),
        sealedName: sealedOf('A_KEY'),
        version: 2,
        keyVersion: 1,
        ciphertext: sealedLike('A_KEY-v2', 96),
      },
      {
        name: secretName(environmentId, 'B_KEY'),
        sealedName: sealedOf('B_KEY'),
        version: 1,
        keyVersion: 1,
        ciphertext: sealedLike('B_KEY-v1', 96),
      },
    ].sort((one, other) => (one.name < other.name ? -1 : 1)); // as SQLite orders text: by code unit

    expect(await call(w, 'GET', `/environments/${environmentId}/bundle`, reader.headers)).toEqual({
      status: 200,
      body: { environment, wrap: sealedLike('read-wrap'), readerId: reader.id, secrets },
    });
    // Values load through a service account: the dashboard reveals one at a time instead.
    expect(await call(w, 'GET', `/environments/${environmentId}/bundle`, owner)).toMatchObject({
      status: 403,
      body: { code: 'NoAccessError' },
    });
  });

  it('stops for an environment in the bin, which only the owner deletes', async () => {
    const { w, owner, environmentId, reader, login, write } = await setup();

    for (const headers of [reader.headers, login.headers]) {
      expect(await call(w, 'DELETE', `/environments/${environmentId}`, headers)).toMatchObject({
        status: 403,
        body: { code: 'OwnerRequiredError' },
      });
    }
    await ok(w, 'DELETE', `/environments/${environmentId}`, owner);

    expect(
      await call(w, 'GET', `/environments/${environmentId}/bundle`, reader.headers),
    ).toMatchObject({
      status: 404,
    });
    expect(await write(environmentId, 'API_KEY', 1)).toMatchObject({ status: 404 });
    expect(await call(w, 'GET', '/environments', owner)).toMatchObject({
      status: 200,
      body: { environments: [] },
    });
  });
});

describe('an org whose names are not sealed yet', () => {
  /**
   * What 0.7 left behind: an environment and a secret under their plain names, and a CI key that
   * reads it.
   */
  const legacy = async (world: StoreWorld) => {
    const { w, accountId } = world;
    const orgId = await world.org('legacy', { isSealed: false });
    const login = await world.pair('laptop');
    const owner = JSON.stringify({ kind: 'owner', id: accountId, name: 'Owner' });
    w.sqlite
      .prepare(
        `INSERT INTO environment (id, org_id, name, public_key, key_version, created_by, created_at)
         VALUES ('legacy-env', ?, 'app/production', ?, 1, ?, 0)`,
      )
      .run(orgId, keyLike('p'), owner);
    w.sqlite.exec(`INSERT INTO secret
        (environment_id, name, current_version, latest_version, updated_at, updated_by, write_id)
      VALUES ('legacy-env', 'API_KEY', 1, 1, 0, '${owner}', 'w')`);
    w.sqlite.exec(`INSERT INTO secret_version
        (environment_id, name, version, key_version, ciphertext, created_by, created_at)
      VALUES ('legacy-env', 'API_KEY', 1, 1, '${sealedLike('legacy-v1', 96)}', '${owner}', 0)`);
    const id = crypto.randomUUID();
    const secret = keyLike('d');
    w.sqlite
      .prepare(
        `INSERT INTO credential (id, account_id, name, public_key, bearer_hash, parent_id, created_at)
         VALUES (?, ?, 'deploy', ?, ?, ?, 0)`,
      )
      .run(id, accountId, keyLike('k'), await tokenHash(secret), login.id);
    w.sqlite
      .prepare(
        `INSERT INTO environment_grant
           (environment_id, credential_id, read_wrap, key_proof, key_version, created_at)
         VALUES ('legacy-env', ?, ?, ?, 1, 0)`,
      )
      .run(id, sealedLike('read-wrap'), sealedLike('key-proof'));
    return {
      orgId,
      login,
      deploy: { id, headers: { authorization: `Bearer baymutt_${id}_${secret}` } },
    };
  };

  it('keeps working by name for what exists: load, write, delete, roll back, list', async () => {
    const world = await storeWorld();
    const { w, owner } = world;
    const { deploy } = await legacy(world);
    const path = '/environments/legacy-env/secrets/API_KEY';

    expect(await call(w, 'GET', '/environments/legacy-env/bundle', deploy.headers)).toMatchObject({
      status: 200,
      body: {
        environment: { name: 'app/production', sealedName: null },
        secrets: [{ name: 'API_KEY', sealedName: null, version: 1 }],
      },
    });
    expect(
      await call(w, 'PUT', path, owner, {
        version: 2,
        keyVersion: 1,
        ciphertext: sealedLike('legacy-v2', 96),
      }),
    ).toMatchObject({
      status: 200,
      body: { name: 'API_KEY', sealedName: null, currentVersion: 2 },
    });
    expect(await call(w, 'DELETE', path, owner)).toMatchObject({ status: 200 });
    expect(
      await call(w, 'POST', `${path}/rollback`, owner, { version: 2, fromBin: true }),
    ).toMatchObject({ status: 200, body: { currentVersion: 2 } });
    expect(await call(w, 'GET', '/environments/legacy-env/secrets', deploy.headers)).toMatchObject({
      status: 200,
      body: { secrets: [{ name: 'API_KEY', sealedName: null }] },
    });
    expect(await call(w, 'GET', '/orgs', world.owner)).toMatchObject({
      body: {
        orgs: expect.arrayContaining([
          expect.objectContaining({ slug: 'legacy', areNamesSealed: false }),
        ]),
      },
    });
  });

  it('makes nothing with a new name', async () => {
    const world = await storeWorld();
    const { w, owner } = world;
    await legacy(world);

    for (const name of ['NEW_KEY', indexOf('legacy-env', 'NEW_KEY')]) {
      expect(
        await call(w, 'PUT', `/environments/legacy-env/secrets/${name}`, owner, {
          version: 1,
          keyVersion: 1,
          ciphertext: sealedLike('x', 96),
          sealedName: sealedOf('NEW_KEY'),
        }),
      ).toMatchObject({ status: 409, body: { code: 'NamesNotSealedError' } });
    }
  });
});

describe('revealing in the dashboard', () => {
  it('answers the owner one version’s ciphertext with the vault open, and logs it', async () => {
    const { w, owner, locked, environmentId, reader, write, apiKey } = await setup();
    await write(environmentId, 'API_KEY', 1);
    await write(environmentId, 'API_KEY', 2);
    const reveal = (version: number, headers = owner) =>
      call(w, 'POST', `/environments/${environmentId}/secrets/${apiKey}/reveal`, headers, {
        version,
      });

    expect(await reveal(1)).toEqual({
      status: 200,
      body: { version: 1, keyVersion: 1, ciphertext: sealedLike('API_KEY-v1', 96) },
    });
    expect(await reveal(3)).toMatchObject({ status: 404, body: { code: 'NotFoundError' } });
    // A session the vault did not open, and a service account even with a read grant, get nothing.
    expect(await reveal(2, locked)).toMatchObject({
      status: 403,
      body: { code: 'VaultLockedError' },
    });
    expect(await reveal(2, reader.headers)).toMatchObject({
      status: 403,
      body: { code: 'OwnerRequiredError' },
    });
    expect(
      w.sqlite
        .prepare(
          "SELECT secret_name, secret_sealed_name, version FROM activity_event WHERE action = 'secret.reveal' ORDER BY id",
        )
        .all(),
    ).toEqual([{ secret_name: apiKey, secret_sealed_name: sealedOf('API_KEY'), version: 1 }]);
  });
});

describe('deleting and rolling back', () => {
  it('a delete hides the value from a load and keeps its versions; a rollback brings one back', async () => {
    const { w, owner, environmentId, reader, write, apiKey, secretName } = await setup();
    await write(environmentId, 'API_KEY', 1);
    await write(environmentId, 'API_KEY', 2);
    const loaded = async () =>
      (
        await ok<{ secrets: { version: number }[] }>(
          w,
          'GET',
          `/environments/${environmentId}/bundle`,
          reader.headers,
        )
      ).secrets.map(({ version }) => version);

    expect(
      await call(w, 'DELETE', `/environments/${environmentId}/secrets/${apiKey}`, reader.headers),
    ).toMatchObject({ status: 403, body: { code: 'OwnerRequiredError' } });
    expect(
      await call(w, 'DELETE', `/environments/${environmentId}/secrets/${apiKey}`, owner),
    ).toMatchObject({ status: 200, body: { currentVersion: null, latestVersion: 2, size: null } });
    expect(await loaded()).toEqual([]);
    expect(w.sqlite.prepare('SELECT COUNT(*) AS versions FROM secret_version').get()).toEqual({
      versions: 2,
    });

    expect(
      await call(w, 'POST', `/environments/${environmentId}/secrets/${apiKey}/rollback`, owner, {
        version: 1,
      }),
    ).toMatchObject({ status: 200, body: { currentVersion: 1, latestVersion: 2 } });
    expect(await loaded()).toEqual([1]);
    // The next write is still one above the highest ever written, never over a kept version.
    expect(await write(environmentId, 'API_KEY', 3)).toMatchObject({
      status: 200,
      body: { currentVersion: 3, latestVersion: 3 },
    });
    expect(
      await call(w, 'POST', `/environments/${environmentId}/secrets/${apiKey}/rollback`, owner, {
        version: 9,
      }),
    ).toMatchObject({ status: 404 });
    expect(
      await call(
        w,
        'DELETE',
        `/environments/${environmentId}/secrets/${secretName(environmentId, 'MISSING')}`,
        owner,
      ),
    ).toMatchObject({ status: 404 });
  });
});

describe('copying and moving', () => {
  it('copies and moves secrets atomically across environments or as a same-environment rename', async () => {
    const { w, owner, environmentId, environment, write, secretName } = await setup();
    const staging = await environment('app/staging');
    await write(environmentId, 'API_KEY', 1);
    await write(environmentId, 'API_KEY', 2);

    // Cross-env copy: target gets v1, source stays live at v2, audit records secret.write only.
    expect(
      await call(
        w,
        'POST',
        `/environments/${environmentId}/secrets/${secretName(environmentId, 'API_KEY')}/copy`,
        owner,
        {
          sourceVersion: 2,
          targetEnvironmentId: staging,
          targetName: secretName(staging, 'API_KEY'),
          targetSealedName: sealedOf('API_KEY'),
          version: 1,
          keyVersion: 1,
          ciphertext: sealedLike('copied-v1', 96),
          overwrite: false,
        },
      ),
    ).toMatchObject({
      status: 200,
      body: {
        name: secretName(staging, 'API_KEY'),
        sealedName: sealedOf('API_KEY'),
        currentVersion: 1,
        latestVersion: 1,
      },
    });
    expect(await ok(w, 'GET', `/environments/${environmentId}/secrets`, owner)).toMatchObject({
      secrets: [{ name: secretName(environmentId, 'API_KEY'), currentVersion: 2 }],
    });

    // Cross-env move with overwrite: true on existing live target -> target v2, source to bin.
    expect(
      await call(
        w,
        'POST',
        `/environments/${environmentId}/secrets/${secretName(environmentId, 'API_KEY')}/move`,
        owner,
        {
          sourceVersion: 2,
          targetEnvironmentId: staging,
          targetName: secretName(staging, 'API_KEY'),
          version: 2,
          keyVersion: 1,
          ciphertext: sealedLike('moved-v2', 96),
          overwrite: true,
        },
      ),
    ).toMatchObject({
      status: 200,
      body: {
        name: secretName(staging, 'API_KEY'),
        sealedName: sealedOf('API_KEY'),
        currentVersion: 2,
        latestVersion: 2,
      },
    });
    expect(await ok(w, 'GET', `/environments/${environmentId}/secrets`, owner)).toMatchObject({
      secrets: [
        {
          name: secretName(environmentId, 'API_KEY'),
          currentVersion: null,
          latestVersion: 2,
          purgeAt: expect.any(Number),
        },
      ],
    });
    expect(
      w.sqlite
        .prepare(
          'SELECT action, environment_id, secret_name, version FROM activity_event ORDER BY id DESC LIMIT 2',
        )
        .all()
        .reverse(),
    ).toEqual([
      {
        action: 'secret.write',
        environment_id: staging,
        secret_name: secretName(staging, 'API_KEY'),
        version: 2,
      },
      {
        action: 'secret.delete',
        environment_id: environmentId,
        secret_name: secretName(environmentId, 'API_KEY'),
        version: null,
      },
    ]);

    // Same-environment rename via move.
    expect(
      await call(
        w,
        'POST',
        `/environments/${staging}/secrets/${secretName(staging, 'API_KEY')}/move`,
        owner,
        {
          sourceVersion: 2,
          targetEnvironmentId: staging,
          targetName: secretName(staging, 'RENAMED_KEY'),
          targetSealedName: sealedOf('RENAMED_KEY'),
          version: 1,
          keyVersion: 1,
          ciphertext: sealedLike('renamed-v1', 96),
          overwrite: false,
        },
      ),
    ).toMatchObject({
      status: 200,
      body: { name: secretName(staging, 'RENAMED_KEY'), currentVersion: 1, latestVersion: 1 },
    });
    const stagingSecrets = (
      await ok<{ secrets: { name: string; currentVersion: number | null }[] }>(
        w,
        'GET',
        `/environments/${staging}/secrets`,
        owner,
      )
    ).secrets;
    expect(Object.fromEntries(stagingSecrets.map(s => [s.name, s.currentVersion]))).toEqual({
      [secretName(staging, 'API_KEY')]: null,
      [secretName(staging, 'RENAMED_KEY')]: 1,
    });

    // Copying back onto the binned name with overwrite: false revives it at latestVersion + 1.
    expect(
      await call(
        w,
        'POST',
        `/environments/${staging}/secrets/${secretName(staging, 'RENAMED_KEY')}/copy`,
        owner,
        {
          sourceVersion: 1,
          targetEnvironmentId: staging,
          targetName: secretName(staging, 'API_KEY'),
          version: 3,
          keyVersion: 1,
          ciphertext: sealedLike('revived-v3', 96),
          overwrite: false,
        },
      ),
    ).toMatchObject({
      status: 200,
      body: {
        name: secretName(staging, 'API_KEY'),
        currentVersion: 3,
        latestVersion: 3,
        purgeAt: null,
      },
    });
  });

  it('enforces owner-only, same-org, non-self, strict overwrite, and version invariants', async () => {
    const { w, owner, locked, environmentId, login, reader, org, environment, write, secretName } =
      await setup();
    const staging = await environment('app/staging');
    const otherOrg = await org('other');
    const elsewhere = await environment('other/prod', otherOrg);
    await write(environmentId, 'SRC', 1);
    await write(staging, 'LIVE', 1);
    await write(staging, 'BINNED', 1);
    await ok(
      w,
      'DELETE',
      `/environments/${staging}/secrets/${secretName(staging, 'BINNED')}`,
      owner,
    );

    const basePayload = {
      sourceVersion: 1,
      targetEnvironmentId: staging,
      targetName: secretName(staging, 'FRESH'),
      targetSealedName: sealedOf('FRESH'),
      version: 1,
      keyVersion: 1,
      ciphertext: sealedLike('v1', 96),
      overwrite: false,
    };

    // Non-owner and locked vault refused.
    for (const op of ['copy', 'move'] as const) {
      const path = `/environments/${environmentId}/secrets/${secretName(environmentId, 'SRC')}/${op}`;
      for (const headers of [reader.headers, login.headers]) {
        expect(await call(w, 'POST', path, headers, basePayload)).toMatchObject({
          status: 403,
          body: { code: 'OwnerRequiredError' },
        });
      }
      expect(await call(w, 'POST', path, locked, basePayload)).toMatchObject({
        status: 403,
        body: { code: 'VaultLockedError' },
      });
    }

    const copyPath = `/environments/${environmentId}/secrets/${secretName(environmentId, 'SRC')}/copy`;
    const movePath = `/environments/${environmentId}/secrets/${secretName(environmentId, 'SRC')}/move`;

    // Self copy/move refused.
    expect(
      await call(w, 'POST', movePath, owner, {
        ...basePayload,
        targetEnvironmentId: environmentId,
        targetName: secretName(environmentId, 'SRC'),
        version: 2,
        overwrite: true,
      }),
    ).toMatchObject({ status: 400, body: { code: 'InvalidRequestError' } });

    // Cross-org refused.
    expect(
      await call(w, 'POST', copyPath, owner, {
        ...basePayload,
        targetEnvironmentId: elsewhere,
        targetName: secretName(elsewhere, 'FRESH'),
      }),
    ).toMatchObject({ status: 404, body: { code: 'NotFoundError' } });

    // Strict overwrite: false on live -> AlreadyExistsError; true on missing or binned -> NotFoundError.
    expect(
      await call(w, 'POST', copyPath, owner, {
        ...basePayload,
        targetName: secretName(staging, 'LIVE'),
        version: 2,
        overwrite: false,
      }),
    ).toMatchObject({ status: 409, body: { code: 'AlreadyExistsError' } });
    expect(
      await call(w, 'POST', copyPath, owner, {
        ...basePayload,
        overwrite: true,
      }),
    ).toMatchObject({ status: 404, body: { code: 'NotFoundError' } });
    expect(
      await call(w, 'POST', copyPath, owner, {
        ...basePayload,
        targetName: secretName(staging, 'BINNED'),
        version: 2,
        overwrite: true,
      }),
    ).toMatchObject({ status: 404, body: { code: 'NotFoundError' } });

    // Source version conflict and target version conflict.
    expect(
      await call(w, 'POST', copyPath, owner, { ...basePayload, sourceVersion: 2 }),
    ).toMatchObject({ status: 409, body: { code: 'VersionConflictError', latestVersion: 1 } });
    expect(await call(w, 'POST', copyPath, owner, { ...basePayload, version: 2 })).toMatchObject({
      status: 409,
      body: { code: 'VersionConflictError', latestVersion: 0 },
    });

    // Missing sealedName on new target refused.
    const { targetSealedName: _, ...withoutSealedName } = basePayload;
    expect(await call(w, 'POST', copyPath, owner, withoutSealedName)).toMatchObject({
      status: 400,
      body: { code: 'InvalidRequestError' },
    });

    // Source missing or binned -> NotFoundError.
    expect(
      await call(
        w,
        'POST',
        `/environments/${staging}/secrets/${secretName(staging, 'BINNED')}/copy`,
        owner,
        basePayload,
      ),
    ).toMatchObject({ status: 404, body: { code: 'NotFoundError' } });
  });

  it('aborts atomically on concurrent source or target races during move', async () => {
    const { w, owner, accountId, environmentId, environment, write, secretName } = await setup();
    const staging = await environment('app/staging');
    await write(environmentId, 'SRC', 1);
    const movePath = `/environments/${environmentId}/secrets/${secretName(environmentId, 'SRC')}/move`;
    const payload = {
      sourceVersion: 1,
      targetEnvironmentId: staging,
      targetName: secretName(staging, 'DEST'),
      targetSealedName: sealedOf('DEST'),
      version: 1,
      keyVersion: 1,
      ciphertext: sealedLike('moved-v1', 96),
      overwrite: false,
    };

    // Race 1: source updates between pre-check and batch -> VersionConflictError, target untouched.
    w.beforeStatement(/INSERT INTO secret\b/, () => {
      w.sqlite
        .prepare(
          'UPDATE secret SET current_version = 2, latest_version = 2 WHERE environment_id = ? AND name = ?',
        )
        .run(environmentId, secretName(environmentId, 'SRC'));
    });
    expect(await call(w, 'POST', movePath, owner, payload)).toMatchObject({
      status: 409,
      body: { code: 'VersionConflictError', latestVersion: 2 },
    });
    expect(await ok(w, 'GET', `/environments/${staging}/secrets`, owner)).toEqual({ secrets: [] });

    // Race 2: target created live between pre-check and batch -> AlreadyExistsError, source stays live.
    w.beforeStatement(/INSERT INTO secret\b/, () => {
      const ownerJson = JSON.stringify({ kind: 'owner', id: accountId, name: 'Test owner' });
      w.sqlite
        .prepare(
          `INSERT INTO secret
             (environment_id, name, sealed_name, current_version, latest_version, updated_at, updated_by, write_id)
           VALUES (?, ?, ?, 1, 1, 0, ?, 'raced')`,
        )
        .run(staging, secretName(staging, 'DEST'), sealedOf('DEST'), ownerJson);
    });
    expect(await call(w, 'POST', movePath, owner, { ...payload, sourceVersion: 2 })).toMatchObject({
      status: 409,
      body: { code: 'AlreadyExistsError' },
    });
    expect(await ok(w, 'GET', `/environments/${environmentId}/secrets`, owner)).toMatchObject({
      secrets: [{ name: secretName(environmentId, 'SRC'), currentVersion: 2 }],
    });
  });
});
