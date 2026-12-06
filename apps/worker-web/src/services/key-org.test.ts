/**
 * A key belongs to exactly one org: the store refuses an ask, a key change or a grant across orgs.
 */
import type { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { call, NAMES_KEY_WRAP, ok, storeWorld } from '../test-store.ts';
import { sealedLike, send } from '../test-support.ts';

/** The org a key belongs to, as the store has it. */
const orgOfKey = (w: { sqlite: DatabaseSync }, keyId: string) =>
  (w.sqlite.prepare('SELECT org_id FROM credential WHERE id = ?').get(keyId) as { org_id: string })
    .org_id;

describe('a key', () => {
  const setup = async () => {
    const world = await storeWorld();
    const other = await world.org('other');
    const production = await world.environment('app/production');
    const elsewhere = await world.environment('app/production', other);
    const login = await world.pair('laptop');
    return { ...world, other, production, elsewhere, login };
  };

  it('belongs to the org of the ask that asked for it', async () => {
    const { w, owner, orgId, production, login, ask, approve } = await setup();
    const asked = await ask(login, [production], { name: 'deploy' });
    expect(asked.answer).toMatchObject({ status: 201, body: { org: { id: orgId } } });
    expect(await approve(asked, [production])).toMatchObject({ status: 200 });
    const { credentials } = await ok<{
      credentials: Array<{ id: string; org: { id: string; slug: string } | null }>;
    }>(w, 'GET', '/credentials', owner);
    expect(credentials.map(({ id, org }) => ({ id, org }))).toEqual([
      { id: login.id, org: null },
      { id: asked.id, org: { id: orgId, slug: 'org-user-1' } },
    ]);
  });

  it('is changed to add environments of its own org only, and keeps its org once it holds nothing', async () => {
    const { w, owner, orgId, other, production, elsewhere, login, serviceAccount } = await setup();
    const key = await serviceAccount([production], { maker: login });
    const change = (inOrg: string, body: { read: string[]; giveBack: string[] }) =>
      call(w, 'POST', '/asks', login.headers, {
        id: crypto.randomUUID(),
        orgId: inOrg,
        reason: 'more',
        steps: [{ type: 'change', keyId: key.id, end: 'keep', ...body }],
      });

    // Not an environment of the ask's org, nor, in an ask of the other org, of the key's.
    expect(await change(orgId, { read: [elsewhere], giveBack: [] })).toMatchObject({
      status: 404,
    });
    expect(await change(other, { read: [elsewhere], giveBack: [] })).toMatchObject({
      status: 400,
      body: {
        code: 'InvalidRequestError',
        message: expect.stringMatching(/belongs to org-user-1/),
      },
    });
    expect(await change(orgId, { read: [], giveBack: [production] })).toMatchObject({
      status: 201,
      body: { steps: [{ status: 'applied' }] },
    });
    const { credentials } = await ok<{
      credentials: Array<{ id: string; org: unknown; grants: unknown[] }>;
    }>(w, 'GET', '/credentials', owner);
    expect(credentials.find(({ id }) => id === key.id)).toMatchObject({
      org: { id: orgId },
      grants: [],
    });
  });

  it('is given access by the owner on environments of its own org only', async () => {
    const { w, owner, production, elsewhere, login, serviceAccount } = await setup();
    const key = await serviceAccount([production], {
      maker: login,
    });
    const refused = { status: 400, body: { code: 'InvalidRequestError' } };
    expect(
      await call(w, 'PUT', `/credentials/${key.id}/grants/${elsewhere}`, owner, {
        readWrap: sealedLike('read-wrap'),
        keyProof: sealedLike('key-proof'),
      }),
    ).toMatchObject(refused);
    expect(
      await call(w, 'PUT', `/environments/${elsewhere}/grants/${key.id}`, owner, {
        readWrap: sealedLike('read-wrap'),
        keyProof: sealedLike('key-proof'),
        keyVersion: 1,
      }),
    ).toMatchObject(refused);
    expect(
      w.sqlite
        .prepare('SELECT COUNT(*) AS n FROM environment_grant WHERE environment_id = ?')
        .get(elsewhere),
    ).toEqual({ n: 0 });
  });

  it('gets the names key of its own org alone: sealing, a wrap put later, and the list refuse or leave out another', async () => {
    const { w, owner, accountId, org, production, login, serviceAccount, seal } = await setup();
    const key = await serviceAccount([production], {
      maker: login,
    });
    const third = await org('third', { isSealed: false });
    const unsealed = await ok<{ environments: unknown[]; secrets: unknown[] }>(
      w,
      'GET',
      `/orgs/${third}/unsealed-names`,
      owner,
    );
    expect(
      await call(w, 'POST', `/orgs/${third}/seal-names`, owner, {
        wraps: [accountId, login.id, key.id].map(readerId => ({ readerId, wrap: NAMES_KEY_WRAP })),
        ...unsealed,
      }),
    ).toMatchObject({ status: 400, body: { code: 'InvalidRequestError' } });
    await seal(third);
    expect(
      await call(w, 'PUT', `/orgs/${third}/names-key-wraps/${key.id}`, owner, {
        wrap: NAMES_KEY_WRAP,
      }),
    ).toMatchObject({ status: 400, body: { code: 'InvalidRequestError' } });
    await ok(w, 'PUT', `/orgs/${third}/names-key-wraps/${login.id}`, owner, {
      wrap: NAMES_KEY_WRAP,
    });
    // A row left from before 0.10 is not handed out.
    w.sqlite
      .prepare(
        'INSERT INTO names_key_wrap (org_id, reader_id, wrap, created_at) VALUES (?, ?, ?, 0)',
      )
      .run(third, key.id, NAMES_KEY_WRAP);
    const listed = await ok<{ namesKeys: Array<{ orgId: string }> }>(
      w,
      'GET',
      '/environments',
      key.headers,
    );
    expect(listed.namesKeys.map(({ orgId }) => orgId)).toEqual([orgOfKey(w, key.id)]);
    const byLogin = await ok<{ namesKeys: Array<{ orgId: string }> }>(
      w,
      'GET',
      '/environments',
      login.headers,
    );
    expect(byLogin.namesKeys.map(({ orgId }) => orgId)).toContain(third);
  });

  it('goes with its org when the org is deleted', async () => {
    const { w, owner, other, elsewhere, login, serviceAccount } = await setup();
    const key = await serviceAccount([elsewhere], { maker: login });
    await ok(w, 'DELETE', `/environments/${elsewhere}`, owner);
    // A purge answers 204, with no body.
    const purged = await w.api(
      `/api/v1/environments/${elsewhere}/purge`,
      send('POST', undefined, owner),
    );
    expect(purged.status).toBe(204);
    await ok(w, 'DELETE', `/orgs/${other}`, owner);
    expect(w.sqlite.prepare('SELECT id FROM credential WHERE id = ?').get(key.id)).toBeUndefined();
    expect(w.sqlite.prepare('SELECT id FROM credential WHERE id = ?').get(login.id)).toEqual({
      id: login.id,
    });
  });
});
