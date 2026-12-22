// Server state as atoms derived from the API definition, and the writes that change it. A write
// that needs the vault takes the owner in its argument: the open vault is never module state an
// atom reads behind a component's back. A list that shows names is a family keyed by the owner,
// since only the open vault opens them.
import {
  type ActivityEvent,
  type Ask,
  type AskStep,
  type BinEnvironment,
  type BinSecret,
  type Environment,
  EnvironmentNameSchema,
  type Org,
  type OrgNamesKeyWrap,
  type PairingRequest,
  type Secret,
  type ServiceAccount,
  type SkippedItem,
} from '@baymutt/api';
import {
  approvePairing,
  createEnvironmentKey,
  createNamesKey,
  endorsedReader,
  grantToTrustedReader,
  type NamesKey,
  openHint,
  openName,
  openNamesKey,
  openOwnedEnvironment,
  openProposedValue,
  openValue,
  randomToken,
  rewrapNamesKey,
  sealItemNote,
  sealName,
  sealNote,
  sealValue,
  vouchedScopedReader,
} from '@baymutt/keys';
import { faultsAsDefects } from '@internal/effect-api';
import * as Effect from 'effect/Effect';
import * as Atom from 'effect/reactivity/Atom';
import * as Reactivity from 'effect/reactivity/Reactivity';
import * as Schema from 'effect/Schema';
import { ApiClient } from './api.ts';
import {
  addPasskey,
  keys,
  type Owner,
  OwnerError,
  recover,
  resume,
  rotateRecoveryKey,
  sendLink,
  setPassword,
  setUp,
  signInWithPasskey,
  signInWithPassword,
  signOut,
  unlockWithPassword,
} from './owner.ts';

// --- the session -------------------------------------------------------------------------------

/** Whether this browser is signed in, read once per page load. A signed-out visitor is a failure here. */
export const sessionAtom = ApiClient.query('account', 'get', { reactivityKeys: ['account'] }).pipe(
  Atom.keepAlive,
);

/** Runs once per page load: the vault this browser kept open, opened again. */
export const resumeAtom = ApiClient.runtime.atom(resume()).pipe(Atom.keepAlive);

export const sendLinkAtom = ApiClient.runtime.fn(sendLink);
export const setUpAtom = ApiClient.runtime.fn(setUp, { reactivityKeys: ['account'] });
export const signInWithPasskeyAtom = ApiClient.runtime.fn(() => signInWithPasskey(), {
  reactivityKeys: ['account'],
});
export const signInWithPasswordAtom = ApiClient.runtime.fn(signInWithPassword, {
  reactivityKeys: ['account'],
});
export const unlockWithPasswordAtom = ApiClient.runtime.fn(unlockWithPassword);
export const recoverAtom = ApiClient.runtime.fn(recover, { reactivityKeys: ['account'] });
export const signOutAtom = ApiClient.runtime.fn(() => signOut());
export const addPasskeyAtom = ApiClient.runtime.fn(addPasskey, { reactivityKeys: ['account'] });
export const setPasswordAtom = ApiClient.runtime.fn(setPassword, { reactivityKeys: ['account'] });
export const rotateRecoveryKeyAtom = ApiClient.runtime.fn(rotateRecoveryKey);

export const removePasskeyAtom = ApiClient.runtime.fn(
  (passkeyId: string) =>
    ApiClient.use(client => client.account.removePasskey({ params: { passkeyId } })).pipe(
      faultsAsDefects,
    ),
  { reactivityKeys: ['account'] },
);

export const removePasswordAtom = ApiClient.runtime.fn(
  () => ApiClient.use(client => client.account.removePassword()).pipe(faultsAsDefects),
  { reactivityKeys: ['account'] },
);

// --- names -------------------------------------------------------------------------------------

/**
 * Each sealed org's names key, by org id. An org missing from `opened` has not sealed its names
 * yet, unless this browser has seen it sealed: then the store withheld its key.
 */
type NamesKeys = {
  readonly opened: ReadonlyMap<string, NamesKey>;
  /** Every org whose names key this browser has opened for the account. */
  readonly seenSealed: ReadonlySet<string>;
};

const accountPublicKey = (owner: Owner) =>
  owner.accountKey.publicKey.toBase64({ alphabet: 'base64url', omitPadding: true });

const SEALED_ORGS = (accountId: string) => `baymutt.sealedOrgs.${accountId}`;

/**
 * The orgs this browser has seen sealed for the account. Only the store says an org is not sealed,
 * so once one was seen sealed, an answer without its names key is the store withholding it: never
 * a reason to take its names as written.
 */
const seenSealedOrgs = (owner: Owner): ReadonlySet<string> => {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(SEALED_ORGS(owner.accountId)) ?? '[]');
    return new Set(Array.isArray(stored) ? stored.filter(id => typeof id === 'string') : []);
  } catch {
    return new Set();
  }
};

const rememberSealed = (owner: Owner, orgIds: Iterable<string>): ReadonlySet<string> => {
  const seen = seenSealedOrgs(owner).union(new Set(orgIds));
  localStorage.setItem(SEALED_ORGS(owner.accountId), JSON.stringify([...seen]));
  return seen;
};

const NAMES_WITHHELD = () =>
  new OwnerError({
    message: 'The store did not hand over this org’s names. Nothing was changed.',
  });

/**
 * An org's names key for a write: null only for an org not sealed yet, and refused for one this
 * browser has seen sealed whose key the store did not hand over.
 */
const namesKeyFor = (namesKeys: NamesKeys, orgId: string) => {
  const namesKey = namesKeys.opened.get(orgId);
  if (namesKey !== undefined) return Effect.succeed(namesKey);
  return namesKeys.seenSealed.has(orgId) ? Effect.fail(NAMES_WITHHELD()) : Effect.succeed(null);
};

/**
 * The owner's own copies, opened with the account key itself: never a key the store vouches for.
 * Every org whose key opens is remembered as sealed in this browser.
 */
const openNamesKeys = (owner: Owner, wraps: ReadonlyArray<OrgNamesKeyWrap>) =>
  keys(async (): Promise<NamesKeys> => {
    const opened = new Map(
      await Promise.all(
        wraps.map(
          async ({ orgId, wrap }) =>
            [
              orgId,
              await openNamesKey({
                wrap,
                orgId,
                readerKey: owner.accountKey,
                readerId: owner.accountId,
                accountPublicKey: accountPublicKey(owner),
              }),
            ] as const,
        ),
      ),
    );
    return { opened, seenSealed: rememberSealed(owner, opened.keys()) };
  }, 'An org’s names do not open with your vault, so they cannot be shown. Nothing was changed.');

/** The names keys as they are now, with the owner's own wraps: for a write, never a cached copy. */
const currentNamesKeys = Effect.fnUntraced(function* (owner: Owner) {
  const { namesKeys = [] } = yield* ApiClient.use(client => client.environments.list());
  return { wraps: namesKeys, namesKeys: yield* openNamesKeys(owner, namesKeys) };
});

/** A name as the store keeps it: its index and the sealed name, or the name itself in an org not sealed yet. */
type Stored = {
  readonly orgId: string;
  readonly scopeId: string;
  readonly name: string;
  readonly sealedName?: string | null | undefined;
};

/**
 * The name a stored one stands for, or null when it does not open, or its org's names key was
 * withheld: the page shows that rather than whatever the store sent.
 */
const openStored = (
  namesKeys: NamesKeys,
  { orgId, scopeId, name, sealedName }: Stored,
): Promise<string | null> => {
  const namesKey = namesKeys.opened.get(orgId) ?? null;
  if (namesKey === null && namesKeys.seenSealed.has(orgId)) return Promise.resolve(null);
  return openName(namesKey, {
    scopeId,
    stored: { name, sealedName: sealedName ?? null },
  }).catch(() => null);
};

/** Shown in place of a name that does not open. It holds a space, so no real name looks like it. */
export const NAME_NOT_OPENED = 'name does not open';

/** An environment as it is named everywhere a name is shown: `<org slug>/<name>`. */
export const addressOf = ({
  orgSlug,
  name,
}: {
  readonly orgSlug: string;
  readonly name: string | null;
}): string => `${orgSlug}/${name ?? NAME_NOT_OPENED}`;

/** By opened name; one that does not open goes last. */
const byName =
  <A>(nameOf: (item: A) => string | null) =>
  (a: A, b: A): number =>
    (nameOf(a) ?? '￿').localeCompare(nameOf(b) ?? '￿');

const environmentListAtom = ApiClient.query('environments', 'list', {
  reactivityKeys: ['environments'],
});

/** The open vault's names keys, from the same list the environments come in. */
const namesKeysAtom = Atom.family((owner: Owner) =>
  ApiClient.runtime.atom(get =>
    Effect.gen(function* () {
      const { namesKeys = [] } = yield* get.result(environmentListAtom);
      return yield* openNamesKeys(owner, namesKeys);
    }),
  ),
);

/**
 * What `make` makes for an open vault, kept for as long as that vault is. For a family of atoms
 * per owner: `Atom.family` holds what it makes weakly, so a family it made would be collected
 * while a page reads its atoms, and the page's next read would be of a new atom with nothing in it.
 */
const perOwner = <T extends object>(make: (owner: Owner) => T) => {
  const made = new WeakMap<Owner, T>();
  return (owner: Owner): T => {
    const kept = made.get(owner);
    if (kept !== undefined) return kept;
    const fresh = make(owner);
    made.set(owner, fresh);
    return fresh;
  };
};

/** Opens every item of a list the store sent, with the names keys the vault holds. */
const opening = <Raw, A, E>(
  owner: Owner,
  read: (get: Atom.AtomContext) => Effect.Effect<Raw, E>,
  open: (raw: Raw, namesKeys: NamesKeys) => Promise<A>,
) =>
  ApiClient.runtime.atom(get =>
    Effect.gen(function* () {
      const raw = yield* read(get);
      const namesKeys = yield* get.result(namesKeysAtom(owner));
      return yield* Effect.promise(() => open(raw, namesKeys));
    }),
  );

// --- orgs --------------------------------------------------------------------------------------

export const orgsAtom = ApiClient.query('orgs', 'list', { reactivityKeys: ['orgs'] }).pipe(
  Atom.mapResult(({ orgs }) => orgs),
);

/** A CLI login: made by `baymutt auth login` and approved here, so it has no parent. It holds no environment. */
export const isLogin = (serviceAccount: Pick<ServiceAccount, 'parentId'>): boolean =>
  serviceAccount.parentId === null;

export type KeyKind = 'login' | 'service-account' | 'agent';

/**
 * What a key is for, by how it was asked: a CLI login, a service account (made for another
 * system: the ask gave a command to pipe the key into) or an agent key (an agent's own, kept in a
 * file). The Worker writes `intent` for every key an ask or a request made; one without it, which
 * the store does not return, is told by its end.
 */
export const kindOf = (
  serviceAccount: Pick<ServiceAccount, 'parentId' | 'intent' | 'expiresAt'>,
): KeyKind => {
  if (isLogin(serviceAccount)) return 'login';
  return serviceAccount.intent ?? (serviceAccount.expiresAt === null ? 'service-account' : 'agent');
};

/** A key whose end has passed. It stays listed until the nightly sweep revokes it, and a later end revives it. */
export const hasEnded = (serviceAccount: Pick<ServiceAccount, 'expiresAt'>, now: number): boolean =>
  serviceAccount.expiresAt !== null && serviceAccount.expiresAt <= now;

/** Who gets an org's names key when it is sealed, and who could not be given it. */
type NamesReaders = {
  readonly readers: ReadonlyArray<{ readonly id: string; readonly publicKey: string }>;
  /** A CLI login or service account whose key the vault cannot verify: it is left out. */
  readonly leftOut: ReadonlyArray<string>;
};

/**
 * Everyone who may list an org's names, each by a key the vault trusts: the owner's account,
 * every CLI login the vault approved, and every key of the org, by the key its CLI login vouched
 * for. Every key of the org, not only those the store lists holding something there: one whose
 * environment is in the bin lists it again once it is restored. One whose key cannot be verified
 * is left out, never trusted on the store's word, and named.
 */
const namesReaders = Effect.fnUntraced(function* (owner: Owner, orgId: string) {
  // An ask's key still waiting for its step is not listed: it gets the names key when approved.
  const { credentials } = yield* ApiClient.use(client => client.credentials.list());
  const readerOf = (
    serviceAccount: ServiceAccount,
  ): Effect.Effect<NamesReaders['readers'][number] | null, OwnerError> => {
    if (isLogin(serviceAccount)) return keys(() => endorsedReader(owner, serviceAccount));
    const maker = credentials.find(({ id }) => id === serviceAccount.parentId);
    return maker === undefined
      ? Effect.succeed(null)
      : keys(() => vouchedScopedReader(owner, { serviceAccount, maker }));
  };
  const verified = yield* Effect.forEach(
    credentials.filter(
      serviceAccount => isLogin(serviceAccount) || serviceAccount.org?.id === orgId,
    ),
    serviceAccount =>
      readerOf(serviceAccount).pipe(
        Effect.orElseSucceed(() => null),
        Effect.map(reader => ({ reader, name: serviceAccount.name })),
      ),
  );
  return {
    readers: [
      { id: owner.accountId, publicKey: accountPublicKey(owner) },
      ...verified.flatMap(({ reader }) => (reader === null ? [] : [reader])),
    ],
    leftOut: verified.flatMap(({ reader, name }) => (reader === null ? [name] : [])),
  } satisfies NamesReaders;
});

/**
 * Seals an org's names, once: a new names key wrapped to everyone who may list them, and every
 * name the org stores as written, sealed and indexed. One write, so the store has them sealed
 * together or not at all; when another tab or a second run got there first, the store refuses
 * this one and the names are already sealed.
 */
const sealOrg = Effect.fnUntraced(function* (owner: Owner, org: Pick<Org, 'id' | 'name'>) {
  const unsealed = yield* ApiClient.use(client =>
    client.orgs.unsealedNames({ params: { id: org.id } }),
  );
  const { readers, leftOut } = yield* namesReaders(owner, org.id);
  const sealed = yield* keys(async () => {
    const { namesKey, wraps } = await createNamesKey({
      accountKey: owner.accountKey,
      orgId: org.id,
      readers,
    });
    return {
      wraps,
      environments: await Promise.all(
        unsealed.environments.map(async ({ id, name }) => ({
          id,
          ...(await sealName(namesKey, { scopeId: org.id, name })),
        })),
      ),
      secrets: await Promise.all(
        unsealed.secrets.map(async ({ environmentId, name }) => ({
          environmentId,
          unsealedName: name,
          ...(await sealName(namesKey, { scopeId: environmentId, name })),
        })),
      ),
    };
  });
  const isSealed = yield* ApiClient.use(client =>
    client.orgs.sealNames({ params: { id: org.id }, payload: sealed }),
  ).pipe(
    Effect.as(true),
    Effect.catchTag('AlreadyExistsError', () => Effect.succeed(false)),
  );
  // Sealed by this write or by one that landed first: either way, sealed from now on.
  rememberSealed(owner, [org.id]);
  return { org: org.name, leftOut: isSealed ? leftOut : [] };
});

/**
 * Seals every org of the owner's that has not sealed its names yet. Safe to run twice and from two
 * tabs. Answers who was left out in each org it sealed. An org this browser has seen sealed is
 * never sealed again on the store's word: that would seal whatever names the store now shows.
 */
export const sealOrgsAtom = ApiClient.runtime.fn(
  (owner: Owner) =>
    Effect.gen(function* () {
      const { orgs } = yield* ApiClient.use(client => client.orgs.list());
      const seenSealed = seenSealedOrgs(owner);
      const sealed = yield* Effect.forEach(
        orgs.filter(org => !org.areNamesSealed && !seenSealed.has(org.id)),
        org => sealOrg(owner, org),
      );
      return sealed.filter(({ leftOut }) => leftOut.length > 0);
    }).pipe(faultsAsDefects),
  {
    reactivityKeys: ['orgs', 'environments', 'secrets', 'bin', 'serviceAccounts', 'audit'],
  },
);

/** A new org, sealed at once while it holds no name. */
export const createOrgAtom = ApiClient.runtime.fn(
  ({ owner, ...org }: { readonly owner: Owner; readonly name: string; readonly slug: string }) =>
    Effect.gen(function* () {
      const created = yield* ApiClient.use(client => client.orgs.create({ payload: org }));
      yield* sealOrg(owner, created);
      return created;
    }).pipe(faultsAsDefects),
  { reactivityKeys: ['orgs', 'environments', 'audit'] },
);

export const deleteOrgAtom = Atom.family((_id: string) =>
  ApiClient.runtime.fn(
    (id: string) =>
      ApiClient.use(client => client.orgs.remove({ params: { id } })).pipe(faultsAsDefects),
    // Deleting an org also removes its keys and the asks waiting in it.
    {
      reactivityKeys: ['orgs', 'serviceAccounts', 'audit'],
    },
  ),
);

// --- environments and secrets ----------------------------------------------------------------------

/** A thing the store names, with its name opened here: null when it does not open. */
type Opened<A> = A & { readonly openedName: string | null };

export type OpenedEnvironment = Opened<Environment>;

const openEnvironment = async (
  environment: Environment,
  namesKeys: NamesKeys,
): Promise<OpenedEnvironment> => ({
  ...environment,
  openedName: await openStored(namesKeys, { ...environment, scopeId: environment.orgId }),
});

/** Every environment of the owner's orgs, sorted by name. */
export const environmentsAtom = Atom.family((owner: Owner) =>
  opening(
    owner,
    get => get.result(environmentListAtom),
    async ({ environments }, namesKeys) =>
      (
        await Promise.all(environments.map(environment => openEnvironment(environment, namesKeys)))
      ).toSorted(byName(({ openedName }) => openedName)),
  ),
);

const environmentQuery = Atom.family((id: string) =>
  ApiClient.query('environments', 'get', { params: { id }, reactivityKeys: ['environments'] }),
);

export const environmentAtom = perOwner(owner =>
  Atom.family((id: string) =>
    opening(owner, get => get.result(environmentQuery(id)), openEnvironment),
  ),
);

export type OpenedSecret = Opened<Secret>;

const secretsQuery = Atom.family((environmentId: string) =>
  ApiClient.query('secrets', 'list', { params: { environmentId }, reactivityKeys: ['secrets'] }),
);

/** An environment's secrets, the bin's among them, sorted by name. */
export const secretsAtom = perOwner(owner =>
  Atom.family((environmentId: string) =>
    opening(
      owner,
      get =>
        Effect.all([
          get.result(environmentQuery(environmentId)),
          get.result(secretsQuery(environmentId)),
        ]),
      async ([{ orgId }, { secrets }], namesKeys): Promise<ReadonlyArray<OpenedSecret>> =>
        (
          await Promise.all(
            secrets.map(async secret => ({
              ...secret,
              openedName: await openStored(namesKeys, {
                ...secret,
                orgId,
                scopeId: environmentId,
              }),
            })),
          )
        ).toSorted(byName(({ openedName }) => openedName)),
    ),
  ),
);

/** A secret as a route names it: by the name the store keeps. */
type SecretKey = { readonly environmentId: string; readonly name: string };

export const versionsAtom = Atom.family(({ environmentId, name }: SecretKey) =>
  ApiClient.query('secrets', 'versions', {
    params: { environmentId, name },
    reactivityKeys: ['secrets'],
  }).pipe(Atom.mapResult(({ versions }) => versions)),
);

const NOT_SEALED_YET = (what: string) =>
  new OwnerError({
    message: `This org’s names are being sealed, so ${what} cannot be made yet. Try again in a moment.`,
  });

/** A new environment's key pair, made here, and the owner's member copy of it: held by the owner alone. */
const environmentKeyPair = Effect.fnUntraced(function* (owner: Owner, environmentId: string) {
  const key = yield* keys(() =>
    createEnvironmentKey({
      voucherKey: owner.accountKey,
      binding: { environmentId, keyVersion: 1 },
      readers: [{ id: owner.accountId, publicKey: accountPublicKey(owner) }],
    }),
  );
  const [own] = key.grants;
  if (own === undefined) return yield* Effect.die('an environment key came with no grant');
  return { publicKey: key.publicKey, memberWrap: own.wrap, memberProof: own.proof };
});

/** Makes an environment under a name already sealed: its key pair made here, held by the owner alone. */
const makeEnvironment = Effect.fnUntraced(function* (
  owner: Owner,
  environment: {
    readonly id: string;
    readonly orgId: string;
    readonly name: string;
    readonly sealedName: string;
  },
) {
  const keyPair = yield* environmentKeyPair(owner, environment.id);
  return yield* ApiClient.use(client =>
    client.environments.create({ payload: { ...environment, ...keyPair } }),
  );
});

/** A new environment in an org: its name sealed here. */
export const createEnvironmentAtom = ApiClient.runtime.fn(
  ({
    owner,
    orgId,
    name,
  }: {
    readonly owner: Owner;
    readonly orgId: string;
    readonly name: string;
  }) =>
    Effect.gen(function* () {
      const namesKey = yield* namesKeyFor((yield* currentNamesKeys(owner)).namesKeys, orgId);
      if (namesKey === null) return yield* NOT_SEALED_YET('an environment');
      const stored = yield* keys(() => sealName(namesKey, { scopeId: orgId, name }));
      return yield* makeEnvironment(owner, { id: crypto.randomUUID(), orgId, ...stored });
    }).pipe(faultsAsDefects),
  { reactivityKeys: ['environments', 'orgs', 'audit'] },
);

export const deleteEnvironmentAtom = ApiClient.runtime.fn(
  (id: string) =>
    ApiClient.use(client => client.environments.remove({ params: { id } })).pipe(faultsAsDefects),
  {
    reactivityKeys: ['environments', 'serviceAccounts', 'grants', 'bin', 'orgs', 'audit'],
  },
);

// --- the bin -----------------------------------------------------------------------------------

export type OpenedBinEnvironment = Opened<BinEnvironment>;
export type OpenedBinSecret = Opened<BinSecret> & { readonly openedEnvironmentName: string | null };

const binQuery = ApiClient.query('bin', 'list', { reactivityKeys: ['bin'] });

export const binAtom = Atom.family((owner: Owner) =>
  opening(
    owner,
    get => get.result(binQuery),
    async ({ environments, secrets }, namesKeys) => ({
      environments: await Promise.all(
        environments.map(
          async (environment): Promise<OpenedBinEnvironment> => ({
            ...environment,
            openedName: await openStored(namesKeys, { ...environment, scopeId: environment.orgId }),
          }),
        ),
      ),
      secrets: await Promise.all(
        secrets.map(
          async (secret): Promise<OpenedBinSecret> => ({
            ...secret,
            openedName: await openStored(namesKeys, { ...secret, scopeId: secret.environmentId }),
            openedEnvironmentName: await openStored(namesKeys, {
              orgId: secret.orgId,
              scopeId: secret.orgId,
              name: secret.environmentName,
              sealedName: secret.environmentSealedName,
            }),
          }),
        ),
      ),
    }),
  ),
);

export const restoreEnvironmentAtom = Atom.family((_id: string) =>
  ApiClient.runtime.fn(
    (id: string) =>
      ApiClient.use(client => client.environments.restore({ params: { id } })).pipe(
        faultsAsDefects,
      ),
    {
      reactivityKeys: ['environments', 'serviceAccounts', 'grants', 'bin', 'orgs', 'audit'],
    },
  ),
);

/** Removes a deleted environment for good, with its secrets, versions and grants. */
export const purgeEnvironmentAtom = Atom.family((_id: string) =>
  ApiClient.runtime.fn(
    (id: string) =>
      ApiClient.use(client => client.environments.purge({ params: { id } })).pipe(faultsAsDefects),
    { reactivityKeys: ['serviceAccounts', 'grants', 'bin', 'audit'] },
  ),
);

/** A deleted secret comes back as its newest version, with every version kept. */
export const restoreSecretAtom = Atom.family((_slot: string) =>
  ApiClient.runtime.fn(
    ({ version, ...params }: SecretKey & { readonly version: number }) =>
      ApiClient.use(client =>
        client.secrets.rollback({ params, payload: { version, fromBin: true } }),
      ).pipe(faultsAsDefects),
    { reactivityKeys: ['secrets', 'environments', 'bin', 'audit'] },
  ),
);

/** Removes a deleted secret for good, every version. */
export const purgeSecretAtom = Atom.family((_slot: string) =>
  ApiClient.runtime.fn(
    (params: SecretKey) =>
      ApiClient.use(client => client.secrets.purge({ params })).pipe(faultsAsDefects),
    { reactivityKeys: ['bin', 'audit'] },
  ),
);

// --- values ------------------------------------------------------------------------------------

/**
 * The environment as the owner's vault proves it: the public key its creator vouched for (the owner,
 * or a CLI login the vault endorsed) and the private key the owner's member copy opens to. Nothing
 * the store lists beside the environment is used past this point.
 */
const ownedEnvironment = Effect.fnUntraced(function* (owner: Owner, environmentId: string) {
  const { memberWrap, memberProof, keyVersion, creator } = yield* ApiClient.use(client =>
    client.environments.memberWrap({ params: { id: environmentId } }),
  );
  const owned = { environmentId, keyVersion, memberWrap, memberProof, creator };
  const { publicKey, key } = yield* keys(() => openOwnedEnvironment(owner, owned));
  return { owned, publicKey, key, keyVersion };
});

/**
 * Seals `value` here, to a public key the vault has just proved, and writes it as the next
 * version. `name` is the name as typed: a new one is sealed for the store, and an existing one is
 * found by the index it already has.
 */
export const writeSecretAtom = ApiClient.runtime.fn(
  ({
    owner,
    environment,
    name,
    value,
  }: {
    readonly owner: Owner;
    readonly environment: Pick<Environment, 'id' | 'orgId'>;
    readonly name: string;
    readonly value: string;
  }) =>
    Effect.gen(function* () {
      const namesKey = yield* namesKeyFor(
        (yield* currentNamesKeys(owner)).namesKeys,
        environment.orgId,
      );
      const { keyVersion, publicKey } = yield* ownedEnvironment(owner, environment.id);
      const { secrets } = yield* ApiClient.use(client =>
        client.secrets.list({ params: { environmentId: environment.id } }),
      );
      // With no names key the name would go out as typed. Nothing trusted says the org is really
      // unsealed (a store could hide its names keys), so a name goes out only if the store already
      // listed it as written: a store that hides the sealing learns no name it did not hold.
      const isListedAsWritten = secrets.some(
        secret => secret.sealedName === null && secret.name === name,
      );
      if (namesKey === null && !isListedAsWritten) return yield* NOT_SEALED_YET('a new secret');
      const stored =
        namesKey === null
          ? { name, sealedName: null }
          : yield* keys(() => sealName(namesKey, { scopeId: environment.id, name }));
      const version = (secrets.find(secret => secret.name === stored.name)?.latestVersion ?? 0) + 1;
      const ciphertext = yield* keys(() =>
        sealValue({
          environmentPublicKey: publicKey,
          slot: { environmentId: environment.id, keyVersion, name, version },
          value,
        }),
      );
      return yield* ApiClient.use(client =>
        client.secrets.write({
          params: { environmentId: environment.id, name: stored.name },
          payload: {
            version,
            keyVersion,
            ciphertext,
            ...(stored.sealedName === null ? {} : { sealedName: stored.sealedName }),
          },
        }),
      );
    }).pipe(faultsAsDefects),
  { reactivityKeys: ['secrets', 'environments', 'audit'] },
);

/**
 * One version's value, opened here with the environment key the vault just proved. The store logs the
 * request and never sees the value. One per secret, and nothing keeps it: a row resets it on hide
 * and when it unmounts, and locking the vault unmounts every row.
 */
export const revealSecretAtom = Atom.family((_slot: string) =>
  ApiClient.runtime.fn(
    ({
      owner,
      environmentId,
      name,
      openedName,
      version,
    }: SecretKey & {
      readonly owner: Owner;
      /** The name the value was sealed under, as the names key opened it. */
      readonly openedName: string;
      readonly version: number;
    }) =>
      Effect.gen(function* () {
        const { key } = yield* ownedEnvironment(owner, environmentId);
        const sealed = yield* ApiClient.use(client =>
          client.secrets.reveal({ params: { environmentId, name }, payload: { version } }),
        );
        return yield* keys(
          () =>
            openValue({
              environmentKey: key,
              slot: {
                environmentId,
                keyVersion: sealed.keyVersion,
                name: openedName,
                // The version asked for, not the one the store says it answered: another
                // version's ciphertext must not open under this one's label.
                version,
              },
              ciphertext: sealed.ciphertext,
            }),
          'The store answered a value that does not open with this environment’s key.',
        );
      }).pipe(faultsAsDefects),
    { reactivityKeys: ['audit'] },
  ),
);

export const removeSecretAtom = ApiClient.runtime.fn(
  (params: SecretKey) =>
    ApiClient.use(client => client.secrets.remove({ params })).pipe(faultsAsDefects),
  { reactivityKeys: ['secrets', 'environments', 'bin', 'audit'] },
);

export const rollbackSecretAtom = ApiClient.runtime.fn(
  ({ version, ...params }: SecretKey & { readonly version: number }) =>
    ApiClient.use(client => client.secrets.rollback({ params, payload: { version } })).pipe(
      faultsAsDefects,
    ),
  { reactivityKeys: ['secrets', 'environments', 'bin', 'audit'] },
);

/**
 * Copies or moves a secret's current value in this browser: opens the source value with the
 * proven source environment key, seals it to the proven destination environment key, and writes
 * the destination (plus deletes the source to the bin for `move`) in one request.
 */
export const copyOrMoveSecretAtom = ApiClient.runtime.fn(
  ({
    owner,
    mode,
    sourceEnvironment,
    sourceSecret,
    sourceVersion,
    targetEnvironment,
    targetName,
    overwrite,
  }: {
    readonly owner: Owner;
    readonly mode: 'copy' | 'move';
    readonly sourceEnvironment: Pick<Environment, 'id' | 'orgId'>;
    readonly sourceSecret: Pick<OpenedSecret, 'name' | 'openedName'>;
    readonly sourceVersion: number;
    readonly targetEnvironment: Pick<Environment, 'id' | 'orgId'>;
    readonly targetName: string;
    readonly overwrite: boolean;
  }) =>
    Effect.gen(function* () {
      const sourceOpenedName = sourceSecret.openedName;
      if (sourceOpenedName === null) {
        return yield* new OwnerError({
          message: 'This secret’s name does not open with your vault. Nothing was changed.',
        });
      }
      const namesKey = yield* namesKeyFor(
        (yield* currentNamesKeys(owner)).namesKeys,
        sourceEnvironment.orgId,
      );
      const sourceOwned = yield* ownedEnvironment(owner, sourceEnvironment.id);
      const targetOwned =
        targetEnvironment.id === sourceEnvironment.id
          ? sourceOwned
          : yield* ownedEnvironment(owner, targetEnvironment.id);
      const { secrets } = yield* ApiClient.use(client =>
        client.secrets.list({ params: { environmentId: targetEnvironment.id } }),
      );
      const isListedAsWritten = secrets.some(
        secret => secret.sealedName === null && secret.name === targetName,
      );
      if (namesKey === null && !isListedAsWritten) return yield* NOT_SEALED_YET('a new secret');
      const stored =
        namesKey === null
          ? { name: targetName, sealedName: null }
          : yield* keys(() =>
              sealName(namesKey, { scopeId: targetEnvironment.id, name: targetName }),
            );
      const version = (secrets.find(secret => secret.name === stored.name)?.latestVersion ?? 0) + 1;
      const sealed = yield* ApiClient.use(client =>
        client.secrets.reveal({
          params: { environmentId: sourceEnvironment.id, name: sourceSecret.name },
          payload: { version: sourceVersion },
        }),
      );
      const value = yield* keys(
        () =>
          openValue({
            environmentKey: sourceOwned.key,
            slot: {
              environmentId: sourceEnvironment.id,
              keyVersion: sealed.keyVersion,
              name: sourceOpenedName,
              version: sourceVersion,
            },
            ciphertext: sealed.ciphertext,
          }),
        'The store answered a value that does not open with this environment’s key. Nothing was changed.',
      );
      const ciphertext = yield* keys(() =>
        sealValue({
          environmentPublicKey: targetOwned.publicKey,
          slot: {
            environmentId: targetOwned.owned.environmentId,
            keyVersion: targetOwned.keyVersion,
            name: targetName,
            version,
          },
          value,
        }),
      );
      return yield* ApiClient.use(client =>
        client.secrets[mode]({
          params: { environmentId: sourceEnvironment.id, name: sourceSecret.name },
          payload: {
            sourceVersion,
            targetEnvironmentId: targetEnvironment.id,
            targetName: stored.name,
            ...(stored.sealedName !== null && { targetSealedName: stored.sealedName }),
            version,
            keyVersion: targetOwned.keyVersion,
            ciphertext,
            overwrite,
          },
        }),
      );
    }).pipe(
      faultsAsDefects,
      Effect.catchTags({
        AlreadyExistsError: () =>
          Effect.fail(
            new OwnerError({
              message:
                'A secret by that name already exists in the destination environment. Confirm overwrite to replace it.',
            }),
          ),
        VersionConflictError: () =>
          Effect.fail(
            new OwnerError({
              message: 'The secret changed while this form was open. Try again.',
            }),
          ),
        NotFoundError: () =>
          Effect.fail(
            new OwnerError({
              message:
                'What you chose changed while this form was open. Check the destination and try again.',
            }),
          ),
      }),
      Effect.onError(() => Reactivity.invalidate(['secrets', 'environments'])),
    ),
  { reactivityKeys: ['secrets', 'environments', 'bin', 'audit'] },
);

// --- CLI logins and service accounts -----------------------------------------------------------

type CredentialGrant = ServiceAccount['grants'][number];

export type OpenedGrant = CredentialGrant & { readonly openedEnvironmentName: string | null };
export type OpenedServiceAccount = Omit<ServiceAccount, 'grants'> & {
  readonly grants: ReadonlyArray<OpenedGrant>;
};

const openGrant = async (grant: CredentialGrant, namesKeys: NamesKeys): Promise<OpenedGrant> => ({
  ...grant,
  openedEnvironmentName: await openStored(namesKeys, {
    orgId: grant.orgId,
    scopeId: grant.orgId,
    name: grant.environmentName,
    sealedName: grant.environmentSealedName,
  }),
});

const credentialListAtom = ApiClient.query('credentials', 'list', {
  reactivityKeys: ['serviceAccounts', 'grants'],
});

/** Every CLI login and key. An ask's key is not listed until its step is approved. */
export const serviceAccountsAtom = Atom.family((owner: Owner) =>
  opening(
    owner,
    get => get.result(credentialListAtom),
    ({ credentials }, namesKeys): Promise<ReadonlyArray<OpenedServiceAccount>> =>
      Promise.all(
        credentials.map(async serviceAccount => ({
          ...serviceAccount,
          grants: (
            await Promise.all(serviceAccount.grants.map(grant => openGrant(grant, namesKeys)))
          ).toSorted(byName(({ openedEnvironmentName }) => openedEnvironmentName)),
        })),
      ),
  ),
);

/**
 * Approves a pairing link: the vault vouches for the login's key, tells it which account key to
 * trust, and hands it the names key of every sealed org, so it can list names. It holds no
 * environment. One request, so the store has it approved with all of them or not at all. Its key
 * is trusted because the owner just compared its code. One per link, so a second link opened in
 * the same tab starts unanswered.
 */
export const pairAtom = Atom.family((_credentialId: string) =>
  ApiClient.runtime.fn(
    ({
      owner,
      request,
      expiresAt,
    }: {
      readonly owner: Owner;
      readonly request: PairingRequest;
      /** The owner's choice, which may differ from what the terminal asked for. */
      readonly expiresAt: number | null;
    }) =>
      Effect.gen(function* () {
        const { pairingSecret, expiresAt: _asked, ...serviceAccount } = request;
        const reader = { id: serviceAccount.id, publicKey: serviceAccount.publicKey };
        const { wraps } = yield* currentNamesKeys(owner);
        const namesKeyWraps = yield* keys(() => rewrapAll(owner, wraps, reader));
        const sealed = yield* keys(() =>
          approvePairing(owner, { ...serviceAccount, pairingSecret }),
        );
        return yield* ApiClient.use(client =>
          client.credentials.pair({
            payload: {
              ...serviceAccount,
              ...sealed,
              ...(expiresAt === null ? {} : { expiresAt }),
              namesKeyWraps,
            },
          }),
        );
      }).pipe(faultsAsDefects),
    { reactivityKeys: ['serviceAccounts', 'audit'] },
  ),
);

/** The owner's own copy of each org's names key, wrapped again to one reader the owner trusts. */
const rewrapAll = (
  owner: Owner,
  wraps: ReadonlyArray<OrgNamesKeyWrap>,
  reader: { readonly id: string; readonly publicKey: string },
): Promise<ReadonlyArray<OrgNamesKeyWrap>> =>
  Promise.all(
    wraps.map(async ({ orgId, wrap }) => ({
      orgId,
      wrap: await rewrapNamesKey({
        ownWrap: wrap,
        orgId,
        accountKey: owner.accountKey,
        accountId: owner.accountId,
        reader,
      }),
    })),
  );

export const setExpiryAtom = ApiClient.runtime.fn(
  ({ id, expiresAt }: { readonly id: string; readonly expiresAt: number | null }) =>
    ApiClient.use(client =>
      client.credentials.setExpiry({ params: { id }, payload: { expiresAt } }),
    ).pipe(faultsAsDefects),
  { reactivityKeys: ['serviceAccounts', 'audit'] },
);

export const revokeServiceAccountAtom = ApiClient.runtime.fn(
  (id: string) =>
    ApiClient.use(client => client.credentials.revoke({ params: { id } })).pipe(faultsAsDefects),
  {
    reactivityKeys: ['serviceAccounts', 'grants', 'audit'],
  },
);

/** Whether a key is to read one environment: `canRead` false takes it away. */
export type AccessChange = {
  readonly environmentId: string;
  readonly orgId: string;
  readonly canRead: boolean;
};

/** Whether the login that asked for it vouched for its key, so a read can be wrapped to it. */
export const isVouched = (serviceAccount: Pick<ServiceAccount, 'keyVoucher'>): boolean =>
  serviceAccount.keyVoucher !== null;

/**
 * Changes what a key reads, keeping its key. A read it gains is wrapped and vouched for to the key
 * its maker vouched for to the account, which the vault trusts through its endorsement of that
 * login: never to the key the store lists. It comes with its org's names key, so the key can list
 * the names there. A key only reads: there is no write to give.
 */
export const changeAccessAtom = ApiClient.runtime.fn(
  ({
    owner,
    serviceAccount,
    maker,
    changes,
  }: {
    readonly owner: Owner;
    readonly serviceAccount: ServiceAccount | OpenedServiceAccount;
    readonly maker: ServiceAccount | OpenedServiceAccount;
    readonly changes: ReadonlyArray<AccessChange>;
  }) =>
    Effect.gen(function* () {
      const holds = (environmentId: string) =>
        serviceAccount.grants.some(grant => grant.environmentId === environmentId);
      const gained = changes.filter(change => change.canRead && !holds(change.environmentId));
      const removed = changes.filter(change => !change.canRead && holds(change.environmentId));
      const reader =
        gained.length === 0
          ? null
          : yield* keys(
              () => vouchedScopedReader(owner, { serviceAccount, maker }),
              'Nothing vouches for this key, so it cannot be given a read. Nothing was changed.',
            );
      // Every wrap and proof is made before the first request, so a vault failure changes nothing.
      // The names key is put again each time, not only in an org it seems new to: what it reads
      // there may be in the bin, and the store lists only what is not.
      const gainedOrgs = new Set(gained.map(({ orgId }) => orgId));
      const namesKeyWraps =
        reader === null
          ? []
          : yield* Effect.gen(function* () {
              const { wraps } = yield* currentNamesKeys(owner);
              return yield* keys(() =>
                rewrapAll(
                  owner,
                  wraps.filter(({ orgId }) => gainedOrgs.has(orgId)),
                  reader,
                ),
              );
            });
      const sealed =
        reader === null
          ? []
          : yield* Effect.forEach(gained, change =>
              Effect.gen(function* () {
                const { owned } = yield* ownedEnvironment(owner, change.environmentId);
                const { readWrap, keyProof } = yield* keys(() =>
                  grantToTrustedReader(owner, owned, reader, { canRead: true }),
                );
                if (readWrap === null) {
                  return yield* Effect.die('a read was wrapped to no one');
                }
                return { environmentId: change.environmentId, readWrap, keyProof };
              }),
            );
      for (const { orgId, wrap } of namesKeyWraps) {
        yield* ApiClient.use(client =>
          client.orgs.putNamesKeyWrap({
            params: { id: orgId, readerId: serviceAccount.id },
            payload: { wrap },
          }),
        );
      }
      for (const { environmentId, readWrap, keyProof } of sealed) {
        yield* ApiClient.use(client =>
          client.credentials.setAccess({
            params: { id: serviceAccount.id, environmentId },
            payload: { readWrap, keyProof },
          }),
        );
      }
      for (const { environmentId } of removed) {
        yield* ApiClient.use(client =>
          client.credentials.removeAccess({ params: { id: serviceAccount.id, environmentId } }),
        );
      }
    }).pipe(
      // Changes are sent one by one, so a failure part-way leaves the earlier ones made: show them.
      Effect.onError(() => Reactivity.invalidate(['serviceAccounts', 'grants', 'audit'])),
      faultsAsDefects,
    ),
  { reactivityKeys: ['serviceAccounts', 'grants', 'audit'] },
);

export const removeGrantAtom = ApiClient.runtime.fn(
  (params: { readonly id: string; readonly credentialId: string }) =>
    ApiClient.use(client => client.environments.removeGrant({ params })).pipe(faultsAsDefects),
  { reactivityKeys: ['grants', 'serviceAccounts', 'audit'] },
);

// --- names a page showed -----------------------------------------------------------------------

/** A name the page showed was opened from what the store sent then; refused unless it still opens to it. */
const SHOWN_NAME_CHANGED = (what: string) =>
  new OwnerError({
    message: `${what} names something other than what this page shows. Nothing was changed; reload the page.`,
  });

/**
 * Opens a stored name again with the names key as it is now, and refuses unless it opens to what
 * the page showed. A name the page could not open is refused too: nothing is answered for it.
 */
const reopenShown = Effect.fnUntraced(function* (
  namesKeys: NamesKeys,
  { shown, what, ...stored }: Stored & { readonly shown: string | null; readonly what: string },
) {
  if (shown === null) return yield* SHOWN_NAME_CHANGED(what);
  const namesKey = yield* namesKeyFor(namesKeys, stored.orgId);
  const name = yield* keys(
    () =>
      openName(namesKey, {
        scopeId: stored.scopeId,
        stored: { name: stored.name, sealedName: stored.sealedName ?? null },
      }),
    `${what} names something that does not open with your vault. Nothing was changed.`,
  );
  if (name !== shown) return yield* SHOWN_NAME_CHANGED(what);
  return name;
});

const isEnvironmentName = Schema.is(EnvironmentNameSchema);

// --- asks -------------------------------------------------------------------------------------

type StepOf<T extends AskStep['type']> = Extract<AskStep, { readonly type: T }>;
type WithEnvironmentName<A> = A & { readonly openedEnvironmentName: string | null };

export type OpenedSecretItem = WithEnvironmentName<StepOf<'secrets'>['items'][number]> & {
  readonly openedName: string | null;
  /**
   * A `set` item's value while its step waits, as the vault opened it: null when it did not open
   * as one the login that asked sealed for this slot. Null for every other item.
   */
  readonly proposed: string | null;
  /**
   * A `paste` item's hint while its step waits, as the vault opened it: null when there is none, or
   * when it did not open as one the login that asked sealed for this slot (`sealedHint` is not null
   * then). Null for every other item.
   */
  readonly openedHint: string | null;
  /**
   * A `copy` or `move` item's source environment name opened under `orgId`. Null for other ops, or
   * when it does not open.
   */
  readonly openedSourceEnvironmentName: string | null;
  /**
   * A `copy` or `move` item's source secret name opened under `sourceEnvironmentId`. Null for
   * other ops, or when it does not open.
   */
  readonly openedSourceName: string | null;
};

export type OpenedAskStep =
  | (Omit<StepOf<'environments'>, 'items'> & {
      readonly items: ReadonlyArray<WithEnvironmentName<StepOf<'environments'>['items'][number]>>;
    })
  | (Omit<StepOf<'access'>, 'read'> & {
      readonly read: ReadonlyArray<WithEnvironmentName<StepOf<'access'>['read'][number]>>;
    })
  | (Omit<StepOf<'change'>, 'holds' | 'read' | 'giveBack'> & {
      readonly holds: ReadonlyArray<OpenedGrant>;
      readonly read: ReadonlyArray<WithEnvironmentName<StepOf<'change'>['read'][number]>>;
      readonly giveBack: ReadonlyArray<WithEnvironmentName<StepOf<'change'>['giveBack'][number]>>;
    })
  | (Omit<StepOf<'secrets'>, 'items'> & { readonly items: ReadonlyArray<OpenedSecretItem> });

export type OpenedAsk = Omit<Ask, 'steps'> & { readonly steps: ReadonlyArray<OpenedAskStep> };

type AskEnvironment = {
  readonly environmentName: string | null;
  readonly environmentSealedName: string | null;
};

/**
 * Every name an ask shows, opened here, and every value it proposes, opened with the key the
 * vault endorsed for the login that asked: never one the store lists beside the ask.
 */
const openAsk = async (owner: Owner, ask: Ask, namesKeys: NamesKeys): Promise<OpenedAsk> => {
  const orgId = ask.org.id;
  const maker = await endorsedReader(owner, ask.maker).catch(() => null);
  const named = async <A extends AskEnvironment>(item: A): Promise<WithEnvironmentName<A>> => ({
    ...item,
    openedEnvironmentName:
      item.environmentName === null
        ? null
        : await openStored(namesKeys, {
            orgId,
            scopeId: orgId,
            name: item.environmentName,
            sealedName: item.environmentSealedName,
          }),
  });
  const openSecretItem = async (
    step: StepOf<'secrets'>,
    item: StepOf<'secrets'>['items'][number],
  ): Promise<OpenedSecretItem> => {
    const openedName = await openStored(namesKeys, {
      orgId,
      scopeId: item.environmentId,
      name: item.name,
      sealedName: item.sealedName,
    });
    const opening =
      maker === null || openedName === null
        ? null
        : {
            accountKey: owner.accountKey,
            loginPublicKey: maker.publicKey,
            slot: {
              askId: ask.id,
              stepIndex: step.index,
              environmentId: item.environmentId,
              name: openedName,
            },
          };
    const proposed =
      item.op !== 'set' || item.value === null || opening === null
        ? null
        : await openProposedValue({ ...opening, ciphertext: item.value }).catch(() => null);
    const openedHint =
      item.op !== 'paste' || item.sealedHint === null || opening === null
        ? null
        : await openHint({ ...opening, ciphertext: item.sealedHint }).catch(() => null);
    const openedSourceEnvironmentName =
      (item.op === 'copy' || item.op === 'move') && item.sourceEnvironmentName !== null
        ? await openStored(namesKeys, {
            orgId,
            scopeId: orgId,
            name: item.sourceEnvironmentName,
            sealedName: item.sourceEnvironmentSealedName,
          })
        : null;
    const openedSourceName =
      item.op === 'copy' || item.op === 'move'
        ? await openStored(namesKeys, {
            orgId,
            scopeId: item.sourceEnvironmentId,
            name: item.sourceName,
            sealedName: item.sourceSealedName,
          })
        : null;
    return {
      ...(await named(item)),
      openedName,
      proposed,
      openedHint,
      openedSourceEnvironmentName,
      openedSourceName,
    };
  };
  const steps = await Promise.all(
    ask.steps.map(async (step): Promise<OpenedAskStep> => {
      if (step.type === 'environments') {
        return { ...step, items: await Promise.all(step.items.map(named)) };
      }
      if (step.type === 'access') return { ...step, read: await Promise.all(step.read.map(named)) };
      if (step.type === 'change') {
        return {
          ...step,
          holds: await Promise.all(step.holds.map(grant => openGrant(grant, namesKeys))),
          read: await Promise.all(step.read.map(named)),
          giveBack: await Promise.all(step.giveBack.map(named)),
        };
      }
      return {
        ...step,
        items: await Promise.all(step.items.map(item => openSecretItem(step, item))),
      };
    }),
  );
  return { ...ask, steps };
};

/** Asks with a step that waits for the owner, newest first: what Asks lists and counts. */
export const pendingAsksAtom = ApiClient.query('asks', 'list', {
  query: {},
  reactivityKeys: ['asks'],
}).pipe(Atom.mapResult(({ asks }) => asks.toSorted((a, b) => b.createdAt - a.createdAt)));

const askQuery = Atom.family((id: string) =>
  ApiClient.query('asks', 'get', { params: { id }, reactivityKeys: ['asks'] }),
);

export const askAtom = perOwner(owner =>
  Atom.family((id: string) =>
    opening(
      owner,
      get => get.result(askQuery(id)),
      (ask, namesKeys) => openAsk(owner, ask, namesKeys),
    ),
  ),
);

/** One item skipped by the owner (or unavailable), with an optional plain-text reason. */
export type SkippedInput = {
  readonly item: number;
  readonly reason: string;
};

/**
 * The answer's step note and any skipped items (with their optional reasons), sealed to the login
 * that asked and bound to this step, item identity, and decision.
 */
const sealedAnswer = Effect.fnUntraced(function* (
  owner: Owner,
  ask: OpenedAsk,
  step: OpenedAskStep,
  {
    decision,
    note,
    skipped,
  }: {
    readonly decision: 'approved' | 'rejected';
    readonly note: string;
    readonly skipped: ReadonlyArray<SkippedInput>;
  },
) {
  const entries = decision === 'rejected' ? skipped.filter(({ reason }) => reason !== '') : skipped;
  const hasItemReason = entries.some(({ reason }) => reason !== '');
  const hasAnyNote = note !== '' || hasItemReason;
  const sealingWhat = (() => {
    if (note !== '' && hasItemReason) return 'your note and reason';
    if (hasItemReason) return 'your reason';
    return 'your note';
  })();
  const maker = hasAnyNote
    ? yield* keys(
        () => endorsedReader(owner, ask.maker),
        `Could not verify the CLI login to seal ${sealingWhat}. Nothing was sent.`,
      )
    : null;
  const sealedStepNote =
    maker !== null && note !== ''
      ? yield* keys(() =>
          sealNote({
            accountKey: owner.accountKey,
            loginPublicKey: maker.publicKey,
            step: { askId: ask.id, stepIndex: step.index, decision },
            note,
          }),
        )
      : undefined;
  const itemIdentityOf = (itemIndex: number) => {
    if (step.type === 'secrets') {
      const found = step.items.find(each => each.item === itemIndex);
      if (found === undefined || found.openedName === null) return null;
      return { environmentId: found.environmentId, name: found.openedName };
    }
    const envItems = (() => {
      if (step.type === 'access') return step.read;
      if (step.type === 'change') return [...step.read, ...step.giveBack];
      return step.items;
    })();
    const found = envItems.find(each => each.item === itemIndex);
    return found === undefined ? null : { environmentId: found.environmentId };
  };
  const sealedSkipped: ReadonlyArray<SkippedItem> = yield* Effect.forEach(
    entries,
    ({ item, reason }) =>
      Effect.gen(function* () {
        if (maker === null || reason === '') return { item };
        const identity = itemIdentityOf(item);
        if (identity === null) {
          return yield* NOTHING_SENT(
            'Could not verify the item to seal your reason. Nothing was sent.',
          );
        }
        const sealedReason = yield* keys(() =>
          sealItemNote({
            accountKey: owner.accountKey,
            loginPublicKey: maker.publicKey,
            item: {
              askId: ask.id,
              stepIndex: step.index,
              itemIndex: item,
              decision,
              ...identity,
            },
            note: reason,
          }),
        );
        return { item, note: sealedReason };
      }),
    { concurrency: 'unbounded' },
  );
  return {
    ...(sealedStepNote !== undefined && { note: sealedStepNote }),
    ...(sealedSkipped.length > 0 && { skipped: sealedSkipped }),
  };
});

const NOTHING_SENT = (message: string) => new OwnerError({ message });

/** Each environment the page showed for a step, opened again: refused unless it opens to the same name. */
const reopenEnvironments = Effect.fnUntraced(function* (
  namesKeys: NamesKeys,
  orgId: string,
  items: ReadonlyArray<WithEnvironmentName<AskEnvironment>>,
) {
  for (const item of items) {
    yield* reopenShown(namesKeys, {
      orgId,
      scopeId: orgId,
      name: item.environmentName ?? '',
      sealedName: item.environmentSealedName,
      shown: item.openedEnvironmentName,
      what: 'This step',
    });
  }
});

/**
 * Read for a key its maker vouched for, learned from that voucher and never from the store's
 * word: each environment's key wrapped to it with the owner's proof, and the ask's org's names
 * key. Nothing for a step that reads nothing.
 */
const readAnswer = Effect.fnUntraced(function* (
  owner: Owner,
  ask: OpenedAsk,
  {
    key,
    read,
    others,
  }: {
    readonly key: {
      readonly id: string;
      readonly publicKey: string;
      readonly keyVoucher: string | null;
    };
    readonly read: ReadonlyArray<WithEnvironmentName<StepOf<'access'>['read'][number]>>;
    /** What else the step names, opened again as the read is. */
    readonly others: ReadonlyArray<WithEnvironmentName<AskEnvironment>>;
  },
) {
  const { wraps, namesKeys } = yield* currentNamesKeys(owner);
  if (read.length > 0 && (yield* namesKeyFor(namesKeys, ask.org.id)) === null) {
    return yield* NOT_SEALED_YET('this step');
  }
  yield* reopenEnvironments(namesKeys, ask.org.id, [...read, ...others]);
  if (read.length === 0) return { grants: [], namesKeyWraps: [] };
  const reader = yield* keys(
    () => vouchedScopedReader(owner, { serviceAccount: key, maker: ask.maker }),
    'Could not verify the key. Nothing was sent.',
  );
  const grants = yield* Effect.forEach(read, ({ environmentId }) =>
    Effect.gen(function* () {
      const { owned, keyVersion } = yield* ownedEnvironment(owner, environmentId);
      const { keyProof, readWrap } = yield* keys(() =>
        grantToTrustedReader(owner, owned, reader, { canRead: true }),
      );
      if (readWrap === null) return yield* Effect.die('a read came with no wrap');
      return { environmentId, readWrap, keyProof, keyVersion };
    }),
  );
  const namesKeyWraps = yield* keys(() =>
    rewrapAll(
      owner,
      wraps.filter(({ orgId }) => orgId === ask.org.id),
      reader,
    ),
  );
  return { grants, namesKeyWraps };
});

/**
 * Each value a secrets step writes, sealed here to the key the vault proves for its environment,
 * for the slot the page read: the proposed value as the vault opened it, the one the owner
 * pasted (by the item's `item` index), a new random one nobody sees, or a source secret's current
 * value re-sealed for `copy` and `move`. Skipped items are omitted.
 */
const secretValues = Effect.fnUntraced(function* (
  owner: Owner,
  ask: OpenedAsk,
  step: Extract<OpenedAskStep, { readonly type: 'secrets' }>,
  pasted: ReadonlyMap<number, string>,
  skippedSet: ReadonlySet<number>,
) {
  const { namesKeys } = yield* currentNamesKeys(owner);
  const kept = step.items.filter(({ item }) => !skippedSet.has(item));
  const environmentIds = new Set<string>();
  for (const entry of kept) {
    environmentIds.add(entry.environmentId);
    if (entry.op === 'copy' || entry.op === 'move') environmentIds.add(entry.sourceEnvironmentId);
  }
  const ownedByEnvironment = new Map(
    yield* Effect.forEach(
      environmentIds,
      environmentId =>
        Effect.map(
          Effect.cached(ownedEnvironment(owner, environmentId)),
          cached => [environmentId, cached] as const,
        ),
      { concurrency: 'unbounded' },
    ),
  );
  const ownedFor = (environmentId: string) =>
    ownedByEnvironment.get(environmentId) ?? ownedEnvironment(owner, environmentId);
  const sourceSlots = [
    ...new Map(
      kept.flatMap(entry => {
        if ((entry.op !== 'copy' && entry.op !== 'move') || entry.sourceCurrentVersion === null) {
          return [];
        }
        const slotKey = `${entry.sourceEnvironmentId}\u0000${entry.sourceName}\u0000${entry.sourceCurrentVersion}`;
        return [
          [
            slotKey,
            {
              environmentId: entry.sourceEnvironmentId,
              name: entry.sourceName,
              version: entry.sourceCurrentVersion,
            },
          ] as const,
        ];
      }),
    ),
  ];
  const revealedBySource = new Map(
    yield* Effect.forEach(
      sourceSlots,
      ([slotKey, { environmentId, name, version }]) =>
        Effect.map(
          Effect.cached(
            ApiClient.use(client =>
              client.secrets.reveal({
                params: { environmentId, name },
                payload: { version },
              }),
            ),
          ),
          cached => [slotKey, cached] as const,
        ),
      { concurrency: 'unbounded' },
    ),
  );
  const revealFor = (environmentId: string, name: string, version: number) =>
    revealedBySource.get(`${environmentId}\u0000${name}\u0000${version}`) ??
    ApiClient.use(client =>
      client.secrets.reveal({ params: { environmentId, name }, payload: { version } }),
    );
  const values = yield* Effect.forEach(
    kept,
    entry =>
      Effect.gen(function* () {
        if (
          entry.op !== 'set' &&
          entry.op !== 'paste' &&
          entry.op !== 'generate' &&
          entry.op !== 'copy' &&
          entry.op !== 'move'
        ) {
          return [];
        }
        const { nextVersion, keyVersion, environmentId } = entry;
        if (nextVersion === null || keyVersion === null) {
          return yield* NOTHING_SENT(
            'The environment does not exist yet. Approve the step that creates it first. Nothing was sent.',
          );
        }
        if (entry.op === 'copy' || entry.op === 'move') {
          const { sourceCurrentVersion, sourceEnvironmentId } = entry;
          if (sourceCurrentVersion === null) {
            return yield* NOTHING_SENT(
              'The source secret is no longer available. Nothing was sent. Refresh the ask and try again.',
            );
          }
          yield* reopenEnvironments(namesKeys, ask.org.id, [entry]);
          const destName = yield* reopenShown(namesKeys, {
            orgId: ask.org.id,
            scopeId: environmentId,
            name: entry.name,
            sealedName: entry.sealedName,
            shown: entry.openedName,
            what: 'This step',
          });
          yield* reopenShown(namesKeys, {
            orgId: ask.org.id,
            scopeId: ask.org.id,
            name: entry.sourceEnvironmentName ?? '',
            sealedName: entry.sourceEnvironmentSealedName,
            shown: entry.openedSourceEnvironmentName,
            what: 'This step',
          });
          const sourceName = yield* reopenShown(namesKeys, {
            orgId: ask.org.id,
            scopeId: sourceEnvironmentId,
            name: entry.sourceName,
            sealedName: entry.sourceSealedName,
            shown: entry.openedSourceName,
            what: 'This step',
          });
          const sourceOwned = yield* ownedFor(sourceEnvironmentId);
          const sealed = yield* revealFor(
            sourceEnvironmentId,
            entry.sourceName,
            sourceCurrentVersion,
          );
          const value = yield* keys(
            () =>
              openValue({
                environmentKey: sourceOwned.key,
                slot: {
                  environmentId: sourceEnvironmentId,
                  keyVersion: sealed.keyVersion,
                  name: sourceName,
                  version: sourceCurrentVersion,
                },
                ciphertext: sealed.ciphertext,
              }),
            'The store answered a source value that does not open with its environment’s key. Nothing was sent.',
          );
          const proven = yield* ownedFor(environmentId);
          if (proven.keyVersion !== keyVersion) {
            return yield* NOTHING_SENT(
              'The environment key changed. Nothing was sent. Refresh the ask and try again.',
            );
          }
          const ciphertext = yield* keys(() =>
            sealValue({
              environmentPublicKey: proven.publicKey,
              slot: { environmentId, keyVersion, name: destName, version: nextVersion },
              value,
            }),
          );
          return [
            {
              item: entry.item,
              version: nextVersion,
              keyVersion,
              ciphertext,
              sourceVersion: sourceCurrentVersion,
            },
          ];
        }
        yield* reopenEnvironments(namesKeys, ask.org.id, [entry]);
        const name = yield* reopenShown(namesKeys, {
          orgId: ask.org.id,
          scopeId: environmentId,
          name: entry.name,
          sealedName: entry.sealedName,
          shown: entry.openedName,
          what: 'This step',
        });
        const value = yield* (() => {
          if (entry.op === 'generate') return Effect.succeed(randomToken());
          if (entry.op === 'paste') {
            const typed = pasted.get(entry.item) ?? '';
            return typed === ''
              ? Effect.fail(new OwnerError({ message: `Paste a value for ${name}.` }))
              : Effect.succeed(typed);
          }
          return entry.proposed === null
            ? Effect.fail(
                NOTHING_SENT(`Could not verify the proposed value for ${name}. Nothing was sent.`),
              )
            : Effect.succeed(entry.proposed);
        })();
        const proven = yield* ownedFor(environmentId);
        if (proven.keyVersion !== keyVersion) {
          return yield* NOTHING_SENT(
            'The environment key changed. Nothing was sent. Refresh the ask and try again.',
          );
        }
        const ciphertext = yield* keys(() =>
          sealValue({
            environmentPublicKey: proven.publicKey,
            slot: { environmentId, keyVersion, name, version: nextVersion },
            value,
          }),
        );
        return [{ item: entry.item, version: nextVersion, keyVersion, ciphertext }];
      }),
    { concurrency: 'unbounded' },
  );
  return values.flat();
});

/**
 * Approves `step` with what this browser makes for its kept items from what the page showed and
 * what the owner chose, and `sealed`, the note and skipped items if any. Each type is sent on its
 * own: the client takes one payload shape per call.
 */
const sendApproval = Effect.fnUntraced(function* (
  owner: Owner,
  ask: OpenedAsk,
  step: OpenedAskStep,
  {
    pasted,
    expiresAt,
    skippedSet,
    sealed,
  }: {
    readonly pasted: ReadonlyMap<number, string>;
    /** The owner's end for a key: null for none; undefined keeps a changed key's own. */
    readonly expiresAt: number | null | undefined;
    readonly skippedSet: ReadonlySet<number>;
    readonly sealed: { readonly note?: string; readonly skipped?: ReadonlyArray<SkippedItem> };
  },
) {
  const params = { id: ask.id, index: step.index };
  if (step.type === 'environments') {
    const kept = step.items.filter(({ item }) => !skippedSet.has(item));
    const { namesKeys } = yield* currentNamesKeys(owner);
    yield* reopenEnvironments(namesKeys, ask.org.id, kept);
    const creates = kept.filter(({ op }) => op === 'create');
    if (creates.some(({ openedEnvironmentName }) => !isEnvironmentName(openedEnvironmentName))) {
      return yield* NOTHING_SENT('An environment name is invalid. Nothing was sent.');
    }
    const made = yield* Effect.forEach(
      creates,
      ({ environmentId }) =>
        Effect.map(environmentKeyPair(owner, environmentId), keyPair => ({
          environmentId,
          ...keyPair,
        })),
      { concurrency: 'unbounded' },
    );
    return yield* ApiClient.use(client =>
      client.asks.approveStep({ params, payload: { type: step.type, creates: made, ...sealed } }),
    );
  }
  if (step.type === 'access') {
    const keptRead = step.read.filter(({ item }) => !skippedSet.has(item));
    const read = yield* readAnswer(owner, ask, { key: step.key, read: keptRead, others: [] });
    return yield* ApiClient.use(client =>
      client.asks.approveStep({
        params,
        payload: { type: step.type, expiresAt: expiresAt ?? null, ...read, ...sealed },
      }),
    );
  }
  if (step.type === 'change') {
    const keptRead = step.read.filter(({ item }) => !skippedSet.has(item));
    const keptGiveBack = step.giveBack.filter(({ item }) => !skippedSet.has(item));
    const read = yield* readAnswer(owner, ask, {
      key: step.key,
      read: keptRead,
      others: keptGiveBack,
    });
    return yield* ApiClient.use(client =>
      client.asks.approveStep({
        params,
        payload: {
          type: step.type,
          ...(expiresAt === undefined ? {} : { expiresAt }),
          ...read,
          ...sealed,
        },
      }),
    );
  }
  const values = yield* secretValues(owner, ask, step, pasted, skippedSet);
  return yield* ApiClient.use(client =>
    client.asks.approveStep({ params, payload: { type: step.type, values, ...sealed } }),
  );
});

const ASK_KEYS = [
  'asks',
  'environments',
  'serviceAccounts',
  'grants',
  'secrets',
  'bin',
  'orgs',
  'audit',
] as const;

const ASK_CHANGED_MESSAGE =
  'Something changed since this ask was made. The ask has been refreshed; review the step and try again.';

/**
 * Approves one step, making in this browser what its kept items name. One write, so the store has
 * all of it or none. One per step (`<ask id>/<index>`), so an answer in flight or failed on one
 * step is not another's.
 */
export const approveStepAtom = Atom.family((_step: string) =>
  ApiClient.runtime.fn(
    ({
      owner,
      ask,
      index,
      note,
      pasted,
      expiresAt,
      skipped = [],
    }: {
      readonly owner: Owner;
      readonly ask: OpenedAsk;
      readonly index: number;
      readonly note: string;
      readonly pasted: ReadonlyMap<number, string>;
      readonly expiresAt: number | null | undefined;
      readonly skipped?: ReadonlyArray<SkippedInput>;
    }) =>
      Effect.gen(function* () {
        const step = ask.steps[index];
        if (step === undefined) return yield* Effect.die(`ask ${ask.id} has no step ${index}`);
        const sealed = yield* sealedAnswer(owner, ask, step, {
          decision: 'approved',
          note,
          skipped,
        });
        const skippedSet = new Set(skipped.map(({ item }) => item));
        return yield* sendApproval(owner, ask, step, { pasted, expiresAt, skippedSet, sealed });
      }).pipe(
        faultsAsDefects,
        // Refusals the page answers by reading the ask again: the step then shows why, and what
        // the owner typed stays. The store's words count steps from 0, the page's from 1.
        Effect.catchTags({
          StepNotApprovableError: () =>
            Effect.fail(
              new OwnerError({
                message:
                  'What this step needs changed. The ask has been refreshed; review the step and try again.',
              }),
            ),
          AlreadyExistsError: () => Effect.fail(new OwnerError({ message: ASK_CHANGED_MESSAGE })),
          VersionConflictError: () => Effect.fail(new OwnerError({ message: ASK_CHANGED_MESSAGE })),
        }),
        Effect.onError(() => Reactivity.invalidate(['asks'])),
      ),
    { reactivityKeys: ASK_KEYS },
  ),
);

/** Rejects one step, with the owner's note and any per-item skip reasons. One per step. */
export const rejectStepAtom = Atom.family((_step: string) =>
  ApiClient.runtime.fn(
    ({
      owner,
      ask,
      index,
      note,
      skipped = [],
    }: {
      readonly owner: Owner;
      readonly ask: OpenedAsk;
      readonly index: number;
      readonly note: string;
      readonly skipped?: ReadonlyArray<SkippedInput>;
    }) =>
      Effect.gen(function* () {
        const step = ask.steps[index];
        if (step === undefined) return yield* Effect.die(`ask ${ask.id} has no step ${index}`);
        const sealed = yield* sealedAnswer(owner, ask, step, {
          decision: 'rejected',
          note,
          skipped,
        });
        return yield* ApiClient.use(client =>
          client.asks.rejectStep({ params: { id: ask.id, index }, payload: sealed }),
        );
      }).pipe(
        faultsAsDefects,
        Effect.onError(() => Reactivity.invalidate(['asks'])),
      ),
    { reactivityKeys: ASK_KEYS },
  ),
);

// --- activity ----------------------------------------------------------------------------------

export type OpenedActivityEvent = ActivityEvent & {
  readonly openedEnvironmentName: string | null;
  readonly openedSecretName: string | null;
};

const activityQuery = Atom.family((orgId: string) =>
  ApiClient.query('activity', 'list', { query: { limit: 100, orgId }, reactivityKeys: ['audit'] }),
);

/** One org's activity, beside the account's own. */
export const activityAtom = perOwner(owner =>
  Atom.family((orgId: string) =>
    opening(
      owner,
      get => get.result(activityQuery(orgId)),
      ({ events }, namesKeys): Promise<ReadonlyArray<OpenedActivityEvent>> =>
        Promise.all(
          events.map(async event => ({
            ...event,
            openedEnvironmentName:
              event.environmentName === null || event.orgId === null
                ? null
                : await openStored(namesKeys, {
                    orgId: event.orgId,
                    scopeId: event.orgId,
                    name: event.environmentName,
                    sealedName: event.environmentSealedName,
                  }),
            openedSecretName:
              event.secretName === null || event.orgId === null || event.environmentId === null
                ? null
                : await openStored(namesKeys, {
                    orgId: event.orgId,
                    scopeId: event.environmentId,
                    name: event.secretName,
                    sealedName: event.secretSealedName,
                  }),
          })),
        ),
    ),
  ),
);
