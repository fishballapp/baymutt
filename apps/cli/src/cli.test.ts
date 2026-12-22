// The CLI against the real Worker app, in process: its own key handling and the real key
// schedule on both sides, with the owner's browser played by `@baymutt/keys` and the API.

import { spawnSync } from 'node:child_process';
import { existsSync, watch } from 'node:fs';
import { utimes } from 'node:fs/promises';
import process from 'node:process';
import { type PairingRequest, PairingRequestSchema } from '@baymutt/api';
import {
  approvePairing,
  createAccountKey,
  createEnvironmentKey,
  createNamesKey,
  createVault,
  derivePasskeyEncKey,
  endorsedReader,
  generateEnvironmentKey,
  generateRecoveryKey,
  grantToTrustedReader,
  importPrivateKey,
  type NamesKey,
  nameIndex,
  type OwnedEnvironment,
  type OwnerKeys,
  openAccountKey,
  openHint,
  openName,
  openOwnedEnvironment,
  openProposedValue,
  openValue,
  recoveryVaultKey,
  rewrapDek,
  rewrapNamesKey,
  sealItemNote,
  sealName,
  sealNote,
  sealValue,
  tokenHash,
  vaultProof,
  vouchedScopedReader,
  wrapEnvironmentKey,
} from '@baymutt/keys';
import { ORIGIN, send, TEST_NOW, type TestWorld, testWorld } from '@baymutt/worker-web/testing';
import * as NodeServices from '@effect/platform-node/NodeServices';
import { describe, expect, it as vitestIt } from '@effect/vitest';
import * as Clock from 'effect/Clock';
import * as ConfigProvider from 'effect/ConfigProvider';
import * as Command from 'effect/cli/Command';
import * as Deferred from 'effect/Deferred';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as FileSystem from 'effect/FileSystem';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import * as Layer from 'effect/Layer';
import * as PlatformError from 'effect/PlatformError';
import * as Schema from 'effect/Schema';
import type * as Scope from 'effect/Scope';
import * as Stdio from 'effect/Stdio';
import * as Stream from 'effect/Stream';
import * as TestClock from 'effect/testing/TestClock';
import * as TestConsole from 'effect/testing/TestConsole';
import { CliLayer, cli } from './app.ts';
import { ASK_JSON_SCHEMA } from './ask-schema.ts';
import { keepAsk, readAsk } from './asks.ts';
import { loadValues } from './environments.ts';
import { Reported } from './errors.ts';
import { KeyStore, Platform } from './key-store.ts';
import { ServiceAccount } from './service-account.ts';
import { Settings } from './settings.ts';

/** Where the CLI runs: its own config home, so its own key and state, and what its environment sets. */
type Seat = { readonly configHome: string; readonly env?: Record<string, string> };

const withSeat = <A, E, R>(world: TestWorld, seat: Seat, effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.provide(
      FetchHttpClient.layer.pipe(
        Layer.provide(Layer.succeed(FetchHttpClient.Fetch, world.fetch as typeof fetch)),
      ),
    ),
    // The file store, on any computer the tests run on: never the developer's keychain.
    Effect.provideService(Platform, 'linux'),
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({
        XDG_CONFIG_HOME: seat.configHome,
        BAYMUTT_URL: ORIGIN,
        ...seat.env,
      }),
    ),
  );

/** Whether `stdout` is one compact JSON object per line (`ask wait` of several), not one pretty-printed object. */
const isLines = (stdout: string) => stdout.split('\n').every(line => /^\{.*\}$/.test(line));

/** What a command's exit says to the shell: 0, the code a `Reported` failure carries, or 1. */
const exitCodeOf = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isSuccess(exit)
    ? 0
    : Exit.findErrorOption(exit).pipe(error =>
        error._tag === 'Some' && error.value instanceof Reported ? error.value.exitCode : 1,
      );

/** What a command printed, as the tests read it. */
const printedBy = Effect.fnUntraced(function* (exitCode: number) {
  const stdout = (yield* TestConsole.logLines).join('\n');
  const stderr = (yield* TestConsole.errorLines).join('\n');
  const lastLine = stderr.split('\n').at(-1) ?? '';
  return {
    exitCode,
    stdout,
    stderr, // Help text, which the parser prints for bad usage, is not a result.
    // One object, pretty-printed; `ask` prints one and then lines, which is neither.
    json: (() => {
      if (!/^[{[]/.test(stdout) || isLines(stdout)) return undefined;
      try {
        return JSON.parse(stdout);
      } catch {
        return undefined;
      }
    })(),
    /** What a command that prints one JSON object per line printed, in the order printed. */
    lines: isLines(stdout) ? stdout.split('\n').map(line => JSON.parse(line)) : [],
    /** The one JSON error line a failure ends with. */
    error: /^\{"error"/.test(lastLine) ? JSON.parse(lastLine).error : undefined,
  };
});

/** The process's own console and stdin: fresh, since a layer is memoized by identity. */
const processLayer = (stdin?: string) =>
  Layer.mergeAll(
    CliLayer,
    Layer.fresh(TestConsole.layer),
    Stdio.layerTest({
      stdin: Stream.make(new TextEncoder().encode(stdin ?? '')),
      stdinIsTerminal: Effect.succeed(stdin === undefined),
    }),
  );

const run = Effect.fnUntraced(function* (
  world: TestWorld,
  seat: Seat,
  args: ReadonlyArray<string>,
  stdin?: string,
) {
  return yield* withSeat(
    world,
    seat,
    Effect.gen(function* () {
      const exit = yield* Effect.exit(Command.runWith(cli, { version: 'test' })(args));
      return yield* printedBy(exitCodeOf(exit));
    }).pipe(Effect.provide(processLayer(stdin))),
  );
});

type PendingSleep = {
  readonly durationMs: number;
  readonly wake: Deferred.Deferred<void>;
};

/**
 * A clock that suspends each poll's `sleep` on a `Deferred` gate so the test advances poll
 * cycles explicitly once all async HTTP and filesystem work for the previous cycle has settled.
 */
const makeStepClock = (initialNow: number) => {
  let currentNow = initialNow;
  let pending: PendingSleep | null = null;
  let pauseWaiter: Deferred.Deferred<PendingSleep> | null = null;

  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: () => currentNow,
    currentTimeMillis: Effect.sync(() => currentNow),
    currentTimeNanosUnsafe: () => BigInt(currentNow) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(currentNow) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => BigInt(currentNow) * 1_000_000n,
    monotonicTimeNanos: Effect.sync(() => BigInt(currentNow) * 1_000_000n),
    sleep: duration =>
      Effect.gen(function* () {
        const entry: PendingSleep = {
          durationMs: Math.max(0, Duration.toMillis(duration)),
          wake: yield* Deferred.make<void>(),
        };
        pending = entry;
        if (pauseWaiter !== null) {
          const waiter = pauseWaiter;
          pauseWaiter = null;
          yield* Deferred.succeed(waiter, entry);
        }
        yield* Deferred.await(entry.wake).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              if (pending === entry) pending = null;
            }),
          ),
        );
      }),
  };

  const awaitPause = Effect.gen(function* () {
    if (pending !== null) return pending;
    const waiter = yield* Deferred.make<PendingSleep>();
    pauseWaiter = waiter;
    return yield* Deferred.await(waiter).pipe(
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          if (pauseWaiter === waiter) pauseWaiter = null;
        }),
      ),
    );
  });

  const release = (entry: PendingSleep) =>
    Effect.gen(function* () {
      if (pending === entry) pending = null;
      currentNow += entry.durationMs;
      yield* Deferred.succeed(entry.wake, undefined);
    });

  return { clock, awaitPause, release };
};

/** Push-driven wait for a spawned subprocess to create `file` inside `directory`. */
const waitForFile = (directory: string, file: string) =>
  Effect.callback<void>(resume => {
    const watcher = watch(directory, () => {
      if (existsSync(file)) {
        watcher.close();
        resume(Effect.void);
      }
    });
    if (existsSync(file)) {
      watcher.close();
      resume(Effect.void);
      return;
    }
    return Effect.sync(() => {
      watcher.close();
    });
  });

/**
 * `baymutt <args>` left running, as an agent's background job is: `body` waits for each poll
 * sleep boundary, reads what was printed, lets the owner answer, releases the next poll, or
 * interrupts the fiber as a harness would.
 */
const running = <A, E, R>(
  world: TestWorld,
  seat: Seat,
  { args, stdin }: { readonly args: ReadonlyArray<string>; readonly stdin?: string },
  body: (job: {
    readonly fiber: Fiber.Fiber<void, unknown>;
    /** Each `print` so far, as the console holds them. */
    readonly printed: Effect.Effect<ReadonlyArray<unknown>>;
    /** Waits until the command reaches its poll sleep gate; fails immediately if it exits early. */
    readonly awaitPause: Effect.Effect<PendingSleep>;
    /** Advances the command's clock past the current poll sleep gate without waiting for the next pause. */
    readonly release: Effect.Effect<void>;
    /** Runs one full poll cycle and waits for the command to pause at the following sleep gate. */
    readonly poll: Effect.Effect<void>;
    /** Releases poll cycles until the command exits and returns what it printed. */
    readonly drain: Effect.Effect<Effect.Success<ReturnType<typeof printedBy>>>;
    readonly result: Effect.Effect<Effect.Success<ReturnType<typeof printedBy>>>;
  }) => Effect.Effect<A, E, R>,
) =>
  withSeat(
    world,
    seat,
    Effect.gen(function* () {
      const stepClock = makeStepClock(world.now());
      const fiber = yield* Effect.forkChild(
        Command.runWith(cli, { version: 'test' })(args).pipe(
          Effect.provideService(Clock.Clock, stepClock.clock),
        ),
      );
      const nextEvent = Effect.raceFirst(
        Effect.map(stepClock.awaitPause, entry => ({ _tag: 'paused' as const, entry })),
        Effect.map(Fiber.await(fiber), exit => ({ _tag: 'exited' as const, exit })),
      );
      const awaitPause = Effect.gen(function* () {
        const event = yield* nextEvent;
        if (event._tag === 'exited') {
          const output = yield* printedBy(exitCodeOf(event.exit));
          return yield* Effect.die(
            new Error(`command exited early (${output.exitCode}): ${output.stderr}`),
          );
        }
        return event.entry;
      });
      const release = Effect.flatMap(awaitPause, stepClock.release);
      const drain = Effect.gen(function* () {
        for (let step = 0; step < 100; step++) {
          const event = yield* nextEvent;
          if (event._tag === 'exited') return yield* printedBy(exitCodeOf(event.exit));
          yield* stepClock.release(event.entry);
        }
        return yield* Effect.die(new Error('the command did not finish polling'));
      });
      return yield* body({
        fiber,
        printed: TestConsole.logLines,
        awaitPause,
        release,
        poll: Effect.andThen(release, Effect.asVoid(awaitPause)),
        drain,
        result: Effect.gen(function* () {
          const exit = yield* Fiber.await(fiber);
          return yield* printedBy(exitCodeOf(exit));
        }),
      });
    }).pipe(Effect.provide(processLayer(stdin))),
  );

/** What this key loads, through the same flow the varlock plugin uses. */
const load = (world: TestWorld, seat: Seat, environment: string) =>
  withSeat(
    world,
    seat,
    Effect.map(loadValues(environment), ({ values }) => values).pipe(
      Effect.provide(
        ServiceAccount.layer.pipe(
          Layer.provideMerge(KeyStore.layer),
          Layer.provideMerge(Settings.layer),
        ),
      ),
    ),
  );

const isRefused = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.exit(effect), Exit.isFailure);

const tempDirectory = Effect.flatMap(FileSystem.FileSystem, fs => fs.makeTempDirectoryScoped());

const seat = Effect.map(tempDirectory, (configHome): Seat => ({ configHome }));

/** The same computer as `login`, using a key `baymutt ask` left in a file. */
const withKeyFile = (login: Seat, keyFile: string): Seat => ({
  ...login,
  env: { ...login.env, BAYMUTT_KEY_FILE: keyFile },
});

const isUuid = (text: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(text);

type AskEnvironment = {
  item: number;
  isSkipped: boolean;
  note: string | null;
  environmentId: string;
  environmentName: string | null;
  environmentSealedName: string | null;
};
type StoredAsk = {
  id: string;
  org: { id: string; slug: string };
  maker: { id: string; publicKey: string; endorsement: string | null };
  steps: Array<{
    type: 'environments' | 'access' | 'change' | 'secrets';
    index: number;
    status: string;
    note: string | null;
    end?: number | 'never' | 'keep';
    command?: string | null;
    key?: { id: string; publicKey: string; keyVoucher: string | null; expiresAt: number | null };
    read?: AskEnvironment[];
    giveBack?: AskEnvironment[];
    items?: Array<
      AskEnvironment & {
        op: string;
        name?: string;
        sealedName?: string | null;
        nextVersion?: number | null;
        keyVersion?: number | null;
        value?: string | null;
        sealedHint?: string | null;
        sourceEnvironmentId?: string;
        sourceEnvironmentName?: string | null;
        sourceEnvironmentSealedName?: string | null;
        sourceName?: string;
        sourceSealedName?: string | null;
        sourceCurrentVersion?: number | null;
        overwrite?: boolean;
      }
    >;
  }>;
};

/** The owner: a real vault and account key, and the dashboard's side of each ceremony. */
const makeOwner = async (world: TestWorld) => {
  const user = world.user();
  const locked = world.signIn(user.id);
  const passkey = { encKey: await derivePasskeyEncKey(crypto.getRandomValues(new Uint8Array(32))) };
  const { vault, wrappedDek } = await createVault(passkey);
  const accountKeys = await createAccountKey(vault);
  const accountId = crypto.randomUUID();
  const proof = await vaultProof(vault, accountId);
  // The dashboard with the vault open: the session, and the proof on every request.
  const session = { ...locked, 'x-baymutt-vault-proof': proof };
  const api = async <Body = Record<string, unknown>>(
    method: string,
    path: string,
    body?: unknown,
  ) => {
    const response = await world.api(`/api/v1${path}`, send(method, body, session));
    const answer = (await response.json()) as Body;
    if (!response.ok) throw new Error(`${method} ${path}: ${JSON.stringify(answer)}`);
    return answer;
  };
  await api('POST', '/account', {
    id: accountId,
    name: 'Test owner',
    ...accountKeys,
    passkey: { credentialId: user.first.credentialId, wrappedDek },
    password: null,
    recoveryWrappedDek: await rewrapDek(
      passkey,
      await recoveryVaultKey(generateRecoveryKey()),
      wrappedDek,
    ),
    vaultProofHash: await tokenHash(proof),
  });
  const keys: OwnerKeys = {
    vault,
    accountId,
    accountKey: await openAccountKey(vault, accountKeys),
  };
  const accountReader = { id: accountId, publicKey: accountKeys.publicKey };

  /** Each org the owner made, by slug, with its names key while its names are sealed. */
  const orgs = new Map<string, { id: string; names: { key: NamesKey; ownWrap: string } | null }>();
  const orgBySlug = (slug: string) => {
    const org = orgs.get(slug);
    if (org === undefined) throw new Error(`no org ${slug}`);
    return org;
  };
  const sealedOrgs = () =>
    [...orgs.values()].flatMap(({ id, names }) => (names === null ? [] : [{ id, ...names }]));
  /** Each environment by its address, as the owner made it or approved it. */
  const environments = new Map<string, { id: string; orgId: string }>();
  const environmentAt = (address: string) => {
    const environment = environments.get(address);
    if (environment === undefined) throw new Error(`no environment ${address}`);
    return environment;
  };
  const namesKeyOf = (orgId: string) => sealedOrgs().find(org => org.id === orgId)?.key ?? null;

  const sealSkippedItems = async ({
    ask,
    step,
    stepIndex,
    decision,
    loginPublicKey,
    skipped,
  }: {
    readonly ask: StoredAsk;
    readonly step: StoredAsk['steps'][number];
    readonly stepIndex: number;
    readonly decision: 'approved' | 'rejected';
    readonly loginPublicKey: string;
    readonly skipped: ReadonlyArray<{ readonly item: number; readonly reason?: string }>;
  }) => {
    if (skipped.length === 0) return {};
    const namesKey = namesKeyOf(ask.org.id);
    const bindingOf = async (itemIndex: number) => {
      if (step.type === 'secrets') {
        const entry = (step.items ?? []).find(each => each.item === itemIndex);
        if (entry === undefined || entry.name === undefined) {
          throw new Error(`step ${stepIndex} has no secret item ${itemIndex}`);
        }
        const sealedName = entry.sealedName ?? null;
        const openedName =
          sealedName === null
            ? entry.name
            : await openName(namesKey, {
                scopeId: entry.environmentId,
                stored: { name: entry.name, sealedName },
              });
        return {
          askId: ask.id,
          stepIndex,
          itemIndex,
          decision,
          environmentId: entry.environmentId,
          name: openedName,
        };
      }
      const envItems = (() => {
        if (step.type === 'access') return step.read ?? [];
        if (step.type === 'change') return [...(step.read ?? []), ...(step.giveBack ?? [])];
        return step.items ?? [];
      })();
      const entry = envItems.find(each => each.item === itemIndex);
      if (entry === undefined) throw new Error(`step ${stepIndex} has no item ${itemIndex}`);
      return {
        askId: ask.id,
        stepIndex,
        itemIndex,
        decision,
        environmentId: entry.environmentId,
      };
    };
    return {
      skipped: await Promise.all(
        skipped.map(async ({ item, reason }) => ({
          item,
          ...(reason !== undefined && {
            note: await sealItemNote({
              accountKey: keys.accountKey,
              loginPublicKey,
              item: await bindingOf(item),
              note: reason,
            }),
          }),
        })),
      ),
    };
  };

  const owned = async (id: string): Promise<OwnedEnvironment> => {
    const { memberWrap, memberProof, keyVersion, creator } = await api<{
      memberWrap: string;
      memberProof: string;
      keyVersion: number;
      creator: OwnedEnvironment['creator'];
    }>('GET', `/environments/${id}/member-wrap`);
    return { environmentId: id, keyVersion, memberWrap, memberProof, creator };
  };

  type Listed = {
    id: string;
    publicKey: string;
    parentId: string | null;
    endorsement: string | null;
  };

  /** A new org, sealed as the dashboard seals one right after making it: its names key wrapped to the owner and each CLI login. */
  const createOrg = async (slug: string, { isSealed = true } = {}) => {
    const { id } = await api<{ id: string }>('POST', '/orgs', { name: slug.toUpperCase(), slug });
    if (!isSealed) {
      orgs.set(slug, { id, names: null });
      return id;
    }
    const { credentials } = await api<{ credentials: Listed[] }>('GET', '/credentials');
    const logins = await Promise.all(
      credentials
        .filter(({ parentId }) => parentId === null)
        .map(login => endorsedReader(keys, login)),
    );
    const { namesKey, wraps } = await createNamesKey({
      accountKey: keys.accountKey,
      orgId: id,
      readers: [accountReader, ...logins],
    });
    const ownWrap = wraps.find(({ readerId }) => readerId === accountId)?.wrap ?? '';
    await api('POST', `/orgs/${id}/seal-names`, { wraps, environments: [], secrets: [] });
    orgs.set(slug, { id, names: { key: namesKey, ownWrap } });
    return id;
  };

  const namesKeyWrapsFor = (reader: { id: string; publicKey: string }, orgIds?: Set<string>) =>
    Promise.all(
      sealedOrgs()
        .filter(({ id }) => orgIds === undefined || orgIds.has(id))
        .map(async ({ id, ownWrap }) => ({
          orgId: id,
          wrap: await rewrapNamesKey({
            ownWrap,
            orgId: id,
            accountKey: keys.accountKey,
            accountId,
            reader,
          }),
        })),
    );

  await createOrg('acme');
  const opened = new Map<string, string>();
  const hints = new Map<string, string>();

  return {
    accountId,
    api,
    createOrg,
    environmentAt,
    /** Approves the link `baymutt auth login` printed, as the pairing page does: each sealed org's names key wrapped to it. */
    approve: async (url: string) => {
      const request: PairingRequest = Schema.decodeUnknownSync(
        Schema.fromJsonString(PairingRequestSchema),
      )(decodeURIComponent(new URL(url).hash.slice(1)));
      const { pairingSecret, ...login } = request;
      await api('POST', '/credentials/pair', {
        ...login,
        ...(await approvePairing(keys, { ...login, pairingSecret })),
        namesKeyWraps: await namesKeyWrapsFor({ id: login.id, publicKey: login.publicKey }),
      });
      return login.id;
    },
    /** An environment made in the dashboard: its key pair made here, its name sealed. */
    createEnvironment: async (address: string) => {
      const [slug = '', ...rest] = address.split('/');
      const org = orgBySlug(slug);
      if (org.names === null) throw new Error(`${slug} is not sealed`);
      const id = crypto.randomUUID();
      const {
        publicKey,
        grants: [member],
      } = await createEnvironmentKey({
        voucherKey: keys.accountKey,
        binding: { environmentId: id, keyVersion: 1 },
        readers: [accountReader],
      });
      await api('POST', '/environments', {
        id,
        orgId: org.id,
        ...(await sealName(org.names.key, { scopeId: org.id, name: rest.join('/') })),
        publicKey,
        memberWrap: member?.wrap,
        memberProof: member?.proof,
      });
      environments.set(address, { id, orgId: org.id });
      return id;
    },
    /** The owner writes a value from the dashboard, sealed in the browser. */
    set: async (address: string, name: string, value: string) => {
      const { id, orgId } = environmentAt(address);
      const environment = await owned(id);
      const { publicKey } = await openOwnedEnvironment(keys, environment);
      const namesKey = namesKeyOf(orgId);
      const stored = namesKey === null ? name : await nameIndex(namesKey, { scopeId: id, name });
      const { secrets } = await api<{ secrets: { name: string; latestVersion: number }[] }>(
        'GET',
        `/environments/${id}/secrets`,
      );
      const version = (secrets.find(secret => secret.name === stored)?.latestVersion ?? 0) + 1;
      await api('PUT', `/environments/${id}/secrets/${stored}`, {
        version,
        keyVersion: environment.keyVersion,
        ciphertext: await sealValue({
          environmentPublicKey: publicKey,
          slot: { environmentId: id, keyVersion: environment.keyVersion, name, version },
          value,
        }),
        ...(namesKey === null || version > 1
          ? {}
          : { sealedName: (await sealName(namesKey, { scopeId: id, name })).sealedName }),
      });
    },
    /** The owner deletes an environment from the dashboard: it goes to the bin. */
    deleteEnvironment: (address: string) =>
      api('DELETE', `/environments/${environmentAt(address).id}`),
    /** The owner deletes a secret from the dashboard: it goes to the bin. */
    deleteSecret: async (address: string, name: string) => {
      const { id, orgId } = environmentAt(address);
      const namesKey = namesKeyOf(orgId);
      const stored = namesKey === null ? name : await nameIndex(namesKey, { scopeId: id, name });
      await api('DELETE', `/environments/${id}/secrets/${stored}`);
    },
    ask: (id: string) => api<StoredAsk>('GET', `/asks/${id}`),
    /** Each value the ask page opened, by `<step>/<name>`: what the owner saw before approving. */
    opened,
    /** Each paste item's hint the ask page opened, by `<step>/<name>`. */
    hints,
    /**
     * What the ask page does on Approve: the owner's browser makes what the step names, as the
     * dashboard will. `pasted` is what the owner pastes for each `paste` item, by name; `note` goes
     * back sealed to the login that asked; `expiresAt` is the end the owner picks for a key (absent:
     * as asked, or for a change, its end kept).
     */
    approveStep: async (
      id: string,
      index: number,
      {
        note,
        pasted = {},
        expiresAt,
        skipped = [],
      }: {
        readonly note?: string;
        readonly pasted?: Record<string, string>;
        readonly expiresAt?: number | null;
        readonly skipped?: ReadonlyArray<{ readonly item: number; readonly reason?: string }>;
      } = {},
    ) => {
      const ask = await api<StoredAsk>('GET', `/asks/${id}`);
      const step = ask.steps[index];
      if (step === undefined) throw new Error(`ask ${id} has no step ${index}`);
      const maker = await endorsedReader(keys, ask.maker);
      const sealedNote =
        note === undefined
          ? {}
          : {
              note: await sealNote({
                accountKey: keys.accountKey,
                loginPublicKey: maker.publicKey,
                step: { askId: id, stepIndex: index, decision: 'approved' },
                note,
              }),
            };
      const namesKey = namesKeyOf(ask.org.id);
      const skippedSet = new Set(skipped.map(entry => entry.item));
      const sealedSkipped = await sealSkippedItems({
        ask,
        step,
        stepIndex: index,
        decision: 'approved',
        loginPublicKey: maker.publicKey,
        skipped,
      });
      const readGrants = async (
        reader: { id: string; publicKey: string },
        read: ReadonlyArray<{ environmentId: string }>,
      ) => ({
        grants: await Promise.all(
          read.map(async ({ environmentId }) => {
            const environment = await owned(environmentId);
            return {
              environmentId,
              keyVersion: environment.keyVersion,
              ...(await grantToTrustedReader(keys, environment, reader, { canRead: true })),
            };
          }),
        ),
        namesKeyWraps:
          read.length === 0 ? [] : await namesKeyWrapsFor(reader, new Set([ask.org.id])),
      });
      const answer = await (async () => {
        if (step.type === 'environments') {
          const creates = (step.items ?? []).filter(
            ({ op, item }) => op === 'create' && !skippedSet.has(item),
          );
          return {
            type: step.type,
            creates: await Promise.all(
              creates.map(async ({ environmentId, environmentName, environmentSealedName }) => {
                const {
                  publicKey,
                  grants: [member],
                } = await createEnvironmentKey({
                  voucherKey: keys.accountKey,
                  binding: { environmentId, keyVersion: 1 },
                  readers: [accountReader],
                });
                const name = await openName(namesKey, {
                  scopeId: ask.org.id,
                  stored: { name: environmentName ?? '', sealedName: environmentSealedName },
                });
                environments.set(`${ask.org.slug}/${name}`, {
                  id: environmentId,
                  orgId: ask.org.id,
                });
                return {
                  environmentId,
                  publicKey,
                  memberWrap: member?.wrap,
                  memberProof: member?.proof,
                };
              }),
            ),
          };
        }
        if (step.type === 'access' || step.type === 'change') {
          const key = step.key;
          if (key === undefined) throw new Error('a key step with no key');
          const reader = await vouchedScopedReader(keys, {
            serviceAccount: key,
            maker: ask.maker,
          });
          const asked = step.end === 'never' || step.end === 'keep' ? null : step.end;
          const end = (() => {
            if (expiresAt !== undefined) return { expiresAt };
            if (step.type === 'change' && step.end === 'keep') return {};
            return { expiresAt: asked === null ? null : world.now() + (asked ?? 0) };
          })();
          const keptRead = (step.read ?? []).filter(({ item }) => !skippedSet.has(item));
          return { type: step.type, ...end, ...(await readGrants(reader, keptRead)) };
        }
        const items = step.items ?? [];
        return {
          type: step.type,
          values: await Promise.all(
            items.flatMap((item, position) => {
              if (skippedSet.has(item.item)) return [];
              const { nextVersion, keyVersion } = item;
              if (typeof nextVersion !== 'number' || typeof keyVersion !== 'number') return [];
              return [
                (async () => {
                  const { environmentId } = item;
                  const name = await openName(namesKeyOf(ask.org.id), {
                    scopeId: environmentId,
                    stored: { name: item.name ?? '', sealedName: item.sealedName ?? null },
                  });
                  const slot = { askId: id, stepIndex: index, environmentId, name };
                  if (typeof item.sealedHint === 'string') {
                    const hint = await openHint({
                      accountKey: keys.accountKey,
                      loginPublicKey: maker.publicKey,
                      slot,
                      ciphertext: item.sealedHint,
                    });
                    hints.set(`${index}/${name}`, hint);
                  }
                  const { value, sourceVersion } = await (async () => {
                    if (item.op === 'paste') return { value: pasted[name] ?? 'pasted' };
                    if (item.op === 'generate') {
                      return { value: `generated-${crypto.randomUUID()}` };
                    }
                    if (item.op === 'copy' || item.op === 'move') {
                      const sourceEnvironmentId = item.sourceEnvironmentId;
                      const storedSourceName = item.sourceName;
                      const sourceCurrentVersion = item.sourceCurrentVersion;
                      if (
                        sourceEnvironmentId === undefined ||
                        storedSourceName === undefined ||
                        typeof sourceCurrentVersion !== 'number'
                      ) {
                        throw new Error(`copy/move item ${position} is missing source metadata`);
                      }
                      const revealed = await api<{
                        version: number;
                        keyVersion: number;
                        ciphertext: string;
                      }>(
                        'POST',
                        `/environments/${sourceEnvironmentId}/secrets/${storedSourceName}/reveal`,
                        { version: sourceCurrentVersion },
                      );
                      const sourceEnv = await owned(sourceEnvironmentId);
                      const { key: sourceKey } = await openOwnedEnvironment(keys, sourceEnv);
                      const sourcePlainName = await openName(namesKeyOf(ask.org.id), {
                        scopeId: sourceEnvironmentId,
                        stored: {
                          name: storedSourceName,
                          sealedName: item.sourceSealedName ?? null,
                        },
                      });
                      const plaintext = await openValue({
                        environmentKey: sourceKey,
                        slot: {
                          environmentId: sourceEnvironmentId,
                          keyVersion: revealed.keyVersion,
                          name: sourcePlainName,
                          version: revealed.version,
                        },
                        ciphertext: revealed.ciphertext,
                      });
                      return { value: plaintext, sourceVersion: sourceCurrentVersion };
                    }
                    return {
                      value: await openProposedValue({
                        accountKey: keys.accountKey,
                        loginPublicKey: maker.publicKey,
                        slot,
                        ciphertext: item.value ?? '',
                      }),
                    };
                  })();
                  opened.set(`${index}/${name}`, value);
                  const environment = await owned(environmentId);
                  const { publicKey } = await openOwnedEnvironment(keys, environment);
                  return {
                    item: position,
                    version: nextVersion,
                    keyVersion,
                    ciphertext: await sealValue({
                      environmentPublicKey: publicKey,
                      slot: { environmentId, keyVersion, name, version: nextVersion },
                      value,
                    }),
                    ...(sourceVersion !== undefined && { sourceVersion }),
                  };
                })(),
              ];
            }),
          ),
        };
      })();
      return api<StoredAsk>('POST', `/asks/${id}/steps/${index}/approve`, {
        ...answer,
        ...sealedNote,
        ...sealedSkipped,
      });
    },
    /** What the ask page does on Reject, with a note and per-item skip reasons if given. */
    rejectStep: async (
      id: string,
      index: number,
      {
        note,
        skipped = [],
      }: {
        readonly note?: string;
        readonly skipped?: ReadonlyArray<{ readonly item: number; readonly reason?: string }>;
      } = {},
    ) => {
      const ask = await api<StoredAsk>('GET', `/asks/${id}`);
      const maker = await endorsedReader(keys, ask.maker);
      const sealedNote =
        note === undefined
          ? {}
          : {
              note: await sealNote({
                accountKey: keys.accountKey,
                loginPublicKey: maker.publicKey,
                step: { askId: id, stepIndex: index, decision: 'rejected' },
                note,
              }),
            };
      const step = ask.steps[index];
      if (step === undefined) throw new Error(`ask ${id} has no step ${index}`);
      const sealedSkipped = await sealSkippedItems({
        ask,
        step,
        stepIndex: index,
        decision: 'rejected',
        loginPublicKey: maker.publicKey,
        skipped,
      });
      return api<StoredAsk>('POST', `/asks/${id}/steps/${index}/reject`, {
        ...sealedNote,
        ...sealedSkipped,
      });
    },
    /**
     * An org as a store from before 0.8 left it: names as written, no names key. What the owner's
     * dashboard has not sealed yet.
     */
    unseal: async (slug: string) => {
      const org = orgBySlug(slug);
      if (org.names === null) return;
      const namesKey = org.names.key;
      const rows = <Row>(sql: string, ...params: string[]) =>
        world.sqlite.prepare(sql).all(...params) as Row[];
      type Stored = { id: string; name: string; sealed_name: string | null };
      const unsealed = rows<Stored>(
        'SELECT id, name, sealed_name FROM environment WHERE org_id = ?',
        org.id,
      );
      world.sqlite.exec('PRAGMA foreign_keys = OFF');
      for (const environment of unsealed) {
        const name = await openName(namesKey, {
          scopeId: org.id,
          stored: { name: environment.name, sealedName: environment.sealed_name },
        });
        world.sqlite
          .prepare('UPDATE environment SET name = ?, sealed_name = NULL WHERE id = ?')
          .run(name, environment.id);
        for (const secret of rows<{ name: string; sealed_name: string | null }>(
          'SELECT name, sealed_name FROM secret WHERE environment_id = ?',
          environment.id,
        )) {
          const plain = await openName(namesKey, {
            scopeId: environment.id,
            stored: { name: secret.name, sealedName: secret.sealed_name },
          });
          world.sqlite
            .prepare(
              'UPDATE secret SET name = ?, sealed_name = NULL WHERE environment_id = ? AND name = ?',
            )
            .run(plain, environment.id, secret.name);
          world.sqlite
            .prepare('UPDATE secret_version SET name = ? WHERE environment_id = ? AND name = ?')
            .run(plain, environment.id, secret.name);
        }
      }
      world.sqlite.prepare('DELETE FROM names_key_wrap WHERE org_id = ?').run(org.id);
      world.sqlite.exec('PRAGMA foreign_keys = ON');
      orgs.set(slug, { id: org.id, names: null });
    },
  };
};
type Owner = Awaited<ReturnType<typeof makeOwner>>;

/** A world with an owner, the org `acme`, and one CLI login paired. */
const paired = Effect.gen(function* () {
  const world = testWorld();
  const owner = yield* Effect.promise(() => makeOwner(world));
  const laptop = yield* seat;
  const pending = yield* run(world, laptop, ['auth', 'login', '--name', 'laptop', '--wait', '0']);
  const loginId = yield* Effect.promise(() => owner.approve(pending.json.url));
  const done = yield* run(world, laptop, ['auth', 'login', '--wait', '0']);
  return { world, owner, laptop, loginId, pending, done };
});

/**
 * A store that answers with no names key and every sealed name `sealedName`: missing, as the 0.7
 * store did, or null, as one would that hides an org's sealing. `urls` holds every URL the client
 * asked for, as it sent it.
 */
const hidingSealing = (world: TestWorld, sealedName: null | undefined) => {
  const urls: string[] = [];
  const store: TestWorld = {
    ...world,
    fetch: async (input, init) => {
      const request = new Request(input, init);
      urls.push(request.url);
      const response = await world.fetch(request);
      const body = JSON.parse(await response.text(), (key, value) => {
        if (key === 'namesKeys') return undefined;
        return key === 'sealedName' ? sealedName : value;
      });
      return new Response(JSON.stringify(body), {
        status: response.status,
        headers: { 'content-type': 'application/json' },
      });
    },
  };
  return { store, urls };
};

type Ask = { readonly reason?: string; readonly steps: ReadonlyArray<unknown> };

/** `baymutt ask --no-wait` from `login`, the ask on stdin, returning at once. */
const ask = (world: TestWorld, login: Seat, { reason = 'run the tests', steps }: Ask) =>
  run(world, login, ['ask', '--no-wait'], JSON.stringify({ reason, steps }));

/** `baymutt ask` that must succeed: the ask's id. */
const asked = Effect.fnUntraced(function* (world: TestWorld, login: Seat, body: Ask) {
  const answer = yield* ask(world, login, body);
  if (answer.exitCode !== 0) throw new Error(`ask exited ${answer.exitCode}: ${answer.stderr}`);
  return answer.json.id as string;
});

/** `baymutt ask wait`, with no wait of its own: the owner has answered, or the test says it has not. */
const wait = (world: TestWorld, login: Seat, id: string, ...flags: ReadonlyArray<string>) =>
  run(world, login, ['ask', 'wait', id, ...flags]);

/** An `access` step reading `read`, the whole ask an agent sends for a key. */
const reading = (...read: ReadonlyArray<string>) => ({ steps: [{ type: 'access', read }] });

/** Asks for a key that reads `read`, has the owner approve, and picks up its file: the loop an agent runs. */
const askApproved = Effect.fnUntraced(function* (
  world: TestWorld,
  owner: Owner,
  login: Seat,
  ...read: ReadonlyArray<string>
) {
  const id = yield* asked(world, login, reading(...read));
  yield* Effect.promise(() => owner.approveStep(id, 0));
  const done = yield* wait(world, login, id);
  if (done.exitCode !== 0) throw new Error(`wait exited ${done.exitCode}: ${done.stderr}`);
  const [line] = done.lines;
  return { id: line.key as string, ask: id, done, agent: withKeyFile(login, line.keyFile) };
});

const keysOf = (seat: Seat) => `${seat.configHome}/baymutt/localhost-5183/keys`;

const PRIVATE_KEY =
  '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg\nline three\n-----END PRIVATE KEY-----';

/** Each test gets its own fresh `TestClock` and `TestConsole` instead of sharing one via `layer()`. */
const it = {
  effect: <A, E>(
    name: string,
    body: () => Effect.Effect<A, E, Layer.Success<typeof NodeServices.layer> | Scope.Scope>,
  ) => vitestIt.effect(name, () => body().pipe(Effect.provide(NodeServices.layer))),
};

describe('pairing', () => {
  it.effect(
    'prints a link and a code, waits for the owner, then pins the account the browser named',
    () =>
      Effect.gen(function* () {
        const { owner, loginId, pending, done, world, laptop } = yield* paired;

        expect(pending).toMatchObject({
          exitCode: 0,
          json: {
            status: 'pending',
            serviceAccountId: loginId,
            code: expect.stringMatching(/^[0-9A-Z]{4}-[0-9A-Z]{4}$/),
          },
        });
        expect(pending.stderr).toContain(pending.json.code);
        expect(done).toMatchObject({
          exitCode: 0,
          json: {
            status: 'loggedIn',
            serviceAccountId: loginId,
            account: { id: owner.accountId, name: 'Test owner' },
          },
        });
        expect((yield* run(world, laptop, ['env', 'list'])).json).toEqual({
          environments: [],
        });
      }),
  );

  it.effect('refuses a welcome the owner’s browser did not seal for this pairing', () =>
    Effect.gen(function* () {
      const world = testWorld();
      const owner = yield* Effect.promise(() => makeOwner(world));
      yield* Effect.promise(() => owner.createEnvironment('acme/app'));
      const laptop = yield* seat;
      const pending = yield* run(world, laptop, ['auth', 'login', '--wait', '0']);
      yield* Effect.promise(() => owner.approve(pending.json.url));
      // The store answers with a welcome of its own making.
      world.sqlite.exec(
        "UPDATE credential SET welcome = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'",
      );

      const done = yield* run(world, laptop, ['auth', 'login', '--wait', '0']);

      expect(done.exitCode).toBe(8);
      expect(done.error).toMatchObject({ code: 'IntegrityError' });
      // Nothing pinned: it cannot vouch for a key it asks for, nor seal a value to the owner.
      expect((yield* ask(world, laptop, reading('acme/app'))).exitCode).toBe(3);
    }),
  );

  it.effect('says a computer with no key is not logged in, with exit code 3', () =>
    Effect.gen(function* () {
      const result = yield* run(testWorld(), yield* seat, ['auth', 'whoami']);

      expect(result.exitCode).toBe(3);
      expect(result.error).toMatchObject({ code: 'UsageError', exitCode: 3 });
      expect(result.stdout).toBe('');
    }),
  );
});

describe('a CLI login', () => {
  it.effect('lists names, which the store keeps sealed, and holds no environment', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { world, owner, laptop } = yield* paired;
      yield* Effect.promise(async () => {
        await owner.createEnvironment('acme/app/production');
        await owner.set('acme/app/production', 'API_KEY', 'the value');
        await owner.set('acme/app/production', 'API_KEY', 'the next value');
      });

      const listed = yield* run(world, laptop, ['env', 'list']);
      expect(listed.json.environments).toMatchObject([
        {
          address: 'acme/app/production',
          name: 'app/production',
          orgSlug: 'acme',
          canRead: false,
        },
      ]);
      expect(listed.json.environments[0]).not.toHaveProperty('canWrite');
      expect(
        (yield* run(world, laptop, ['secret', 'list', 'acme/app/production'])).json,
      ).toMatchObject({
        environment: 'acme/app/production',
        secrets: [{ name: 'API_KEY', currentVersion: 2 }],
      });
      expect(
        (yield* run(world, laptop, ['secret', 'history', 'acme/app/production', 'API_KEY'])).json
          .versions,
      ).toHaveLength(2);
      expect((yield* run(world, laptop, ['org', 'list'])).json.orgs).toMatchObject([
        { slug: 'acme', areNamesSealed: true },
      ]);
      const schema = `${yield* tempDirectory}/.env.schema`;
      yield* fs.writeFileString(schema, 'API_KEY=\nSTRIPE_KEY=\n');
      const checked = yield* run(world, laptop, [
        'secret',
        'check',
        'acme/app/production',
        '--schema',
        schema,
      ]);
      expect(checked.json).toMatchObject({ present: ['API_KEY'], missing: ['STRIPE_KEY'] });
      expect(checked.error.message).toContain('baymutt ask');

      // The store holds neither name as written.
      const stored = JSON.stringify(
        world.sqlite
          .prepare('SELECT name, sealed_name FROM environment')
          .all()
          .concat(world.sqlite.prepare('SELECT name, sealed_name FROM secret').all()),
      );
      expect(stored).not.toContain('app/production');
      expect(stored).not.toContain('API_KEY');
    }),
  );

  it.effect('has only the `<thing> <action>` names, and one way to ask', () =>
    Effect.gen(function* () {
      const { world, owner, laptop } = yield* paired;
      yield* Effect.promise(() => owner.createEnvironment('acme/app/production'));
      for (const args of [
        ['login'],
        ['logout'],
        ['whoami'],
        ['orgs'],
        ['environments'],
        ['envs'],
        ['secrets', 'acme/app/production'],
        ['set', 'acme/app/production', 'API_KEY'],
        ['service-accounts', 'list'],
        ['service-account', 'list'],
        ['service-account', 'revoke', 'some-id'],
        ['env', 'ls'],
        ['bin', 'ls'],
        ['key', 'ls'],
        // Asking is one ask, and nothing writes but the owner.
        ['ask', 'access', '--read', 'acme/app/production', '--reason', 'r'],
        ['ask', 'change', crypto.randomUUID(), '--read', 'acme/app/production'],
        ['ask', 'create-environment', 'acme/app/dev', '--reason', 'r'],
        ['ask', 'paste-link', 'acme/app/production', 'K', '--reason', 'r', '--where', 'w'],
        ['secret', 'set', 'acme/app/production', 'K'],
        ['secret', 'generate', 'acme/app/production', 'K'],
        ['secret', 'delete', 'acme/app/production', 'K'],
        ['secret', 'rollback', 'acme/app/production', 'K', '--to', '1'],
        ['bin', 'restore', 'acme/app/production', 'K'],
      ]) {
        expect((yield* run(world, laptop, args, 'x')).exitCode, args.join(' ')).not.toBe(0);
      }
      expect(world.sqlite.prepare('SELECT COUNT(*) AS n FROM ask').get()).toEqual({ n: 0 });
      // `environment` is the one alias, and the same list answers to it.
      expect((yield* run(world, laptop, ['environment', 'list'])).json.environments).toHaveLength(
        1,
      );
      // A bare group prints its help.
      for (const group of ['auth', 'org', 'env', 'secret', 'bin', 'key', 'activity']) {
        const bare = yield* run(world, laptop, [group]);
        expect(bare.json, group).toBeUndefined();
        expect(bare.stdout + bare.stderr, group).toContain('SUBCOMMANDS');
        expect(bare.stdout + bare.stderr, group).toContain(`baymutt ${group} <subcommand>`);
      }
    }),
  );

  it.effect('is refused a load, with the ask that gets one', () =>
    Effect.gen(function* () {
      const { world, owner, laptop } = yield* paired;
      yield* Effect.promise(async () => {
        await owner.createEnvironment('acme/app/production');
        await owner.set('acme/app/production', 'API_KEY', 'the value');
      });

      const loaded = yield* Effect.flip(load(world, laptop, 'acme/app/production'));
      expect(loaded.message).toContain('`access` step that reads acme/app/production');
      expect(loaded.message).toContain('baymutt ask');
    }),
  );
});

describe('ask schema and ask --check', () => {
  /** A world that fails any request: these commands never reach the store. */
  const offline = (): TestWorld => ({
    ...testWorld(),
    fetch: () => Promise.reject(new Error('the network was used')),
  });
  const VALUES = ['file-secret-xyz', 'dotenv-secret-xyz', 'env-secret-xyz'];
  const askWith = (from: ReadonlyArray<unknown>) =>
    JSON.stringify({
      reason: 'set up the preview',
      steps: [
        { type: 'environments', items: [{ op: 'create', environment: 'acme/app' }] },
        {
          type: 'secrets',
          items: from.map((source, index) => ({
            op: 'set',
            environment: 'acme/app',
            name: `S${index}`,
            from: source,
          })),
        },
      ],
    });

  it.effect('prints the format with no login and no network', () =>
    Effect.gen(function* () {
      const printed = yield* run(offline(), yield* seat, ['ask', 'schema']);
      expect(printed.exitCode).toBe(0);
      expect(printed.json).toEqual(JSON.parse(JSON.stringify(ASK_JSON_SCHEMA)));
      expect(printed.json.description).toContain('one org');
    }),
  );

  it.effect('checks an ask and sends nothing, printing no value', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const world = offline();
      const computer = yield* seat;
      const here = yield* tempDirectory;
      yield* fs.writeFileString(`${here}/key.pem`, VALUES[0] ?? '');
      yield* fs.writeFileString(`${here}/.env`, `OTHER=${VALUES[1]}\n`);
      const ask = askWith([
        { file: `${here}/key.pem` },
        { dotenv: `${here}/.env`, key: 'OTHER' },
        { env: 'FROM_THE_ENVIRONMENT' },
      ]);

      const checked = yield* run(
        world,
        { ...computer, env: { FROM_THE_ENVIRONMENT: VALUES[2] ?? '' } },
        ['ask', '--check'],
        ask,
      );

      expect(checked.exitCode).toBe(0);
      expect(checked.lines).toEqual([
        {
          isWellFormed: true,
          isSent: false,
          org: 'acme',
          steps: [
            { index: 0, type: 'environments' },
            { index: 1, type: 'secrets' },
          ],
          next: expect.stringContaining('Nothing was sent'),
        },
      ]);
      for (const value of VALUES) expect(checked.stdout + checked.stderr).not.toContain(value);
      expect(world.sqlite.prepare('SELECT COUNT(*) AS n FROM ask').get()).toEqual({ n: 0 });
      // The same ask as a file.
      yield* fs.writeFileString(`${here}/ask.json`, ask);
      const asFile = yield* run(world, { ...computer, env: { FROM_THE_ENVIRONMENT: 'x' } }, [
        'ask',
        '--check',
        `${here}/ask.json`,
      ]);
      expect(asFile.lines[0]).toMatchObject({ isWellFormed: true, isSent: false });
    }),
  );

  it.effect('refuses as `ask` does: the same sentence and the same exit code', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { world, owner, laptop } = yield* paired;
      yield* Effect.promise(() => owner.createEnvironment('acme/a'));
      const offlineWorld = offline();
      const computer = yield* seat;
      const here = yield* tempDirectory;
      yield* fs.writeFileString(`${here}/large`, 'x'.repeat(65_537));
      const cases: ReadonlyArray<readonly [string, number]> = [
        ['{"reason": ', 2],
        [
          JSON.stringify({
            reason: 'r',
            steps: [{ type: 'access', read: ['acme/a', 'globex/b'] }],
          }),
          2,
        ],
        [
          JSON.stringify({
            reason: 'r',
            steps: [{ type: 'access', read: ['acme/a'], expires: '1w' }],
          }),
          2,
        ],
        [
          JSON.stringify({
            reason: 'r',
            steps: [{ type: 'access', read: ['acme/a'], expires: '99999d' }],
          }),
          2,
        ],
        [askWith([{ file: `${here}/none` }]), 5],
        [askWith([{ env: 'NOT_SET_ANYWHERE' }]), 5],
        [askWith([{ file: `${here}/large` }]), 2],
      ];
      for (const [ask, exitCode] of cases) {
        // `--check` runs with no login and no network; compare its exact error against a logged-in `ask`.
        const checked = yield* run(offlineWorld, computer, ['ask', '--check'], ask);
        const asked = yield* run(world, laptop, ['ask'], ask);
        expect(checked.exitCode, ask).toBe(exitCode);
        expect(asked.exitCode, ask).toBe(exitCode);
        expect(checked.error, ask).toEqual(asked.error);
      }
      // Without a login, `ask` refuses at the login layer (exit 3) while `--check` still validates.
      expect((yield* run(offlineWorld, computer, ['ask'], cases[4]?.[0])).exitCode).toBe(3);

      // `copy` and `move` validate offline via `--check`, and reading from a created env is refused identically.
      const copyMoveAsk = JSON.stringify({
        reason: 'copy and move secrets',
        steps: [
          {
            type: 'secrets',
            items: [
              {
                op: 'copy',
                environment: 'acme/preview',
                name: 'SMTP_PASSWORD',
                from: { environment: 'acme/a' },
              },
              {
                op: 'move',
                environment: 'acme/preview',
                name: 'WEBHOOK_SECRET',
                from: { environment: 'acme/a', name: 'OLD_WEBHOOK_SECRET' },
                overwrite: true,
              },
            ],
          },
        ],
      });
      const checkedCopyMove = yield* run(offlineWorld, computer, ['ask', '--check'], copyMoveAsk);
      expect(checkedCopyMove.exitCode).toBe(0);
      expect(checkedCopyMove.lines[0]).toMatchObject({
        isWellFormed: true,
        isSent: false,
        org: 'acme',
        steps: [{ index: 0, type: 'secrets' }],
      });

      const fromCreatedAsk = JSON.stringify({
        reason: 'copy from newly created env',
        steps: [
          { type: 'environments', items: [{ op: 'create', environment: 'acme/brand-new' }] },
          {
            type: 'secrets',
            items: [
              {
                op: 'copy',
                environment: 'acme/a',
                name: 'A',
                from: { environment: 'acme/brand-new' },
              },
            ],
          },
        ],
      });
      const checkedCreated = yield* run(offlineWorld, computer, ['ask', '--check'], fromCreatedAsk);
      const askedCreated = yield* run(world, laptop, ['ask'], fromCreatedAsk);
      expect(checkedCreated.exitCode).toBe(2);
      expect(askedCreated.exitCode).toBe(2);
      expect(checkedCreated.error).toEqual(askedCreated.error);
      expect(checkedCreated.error.message).toContain(
        'steps[1].items[0].from.environment: acme/brand-new is created in an earlier step and has no secrets yet.',
      );
    }),
  );
});

describe('ask', () => {
  it.effect('asks for every step type in one ask; wait finishes each, with the owner’s note', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { world, owner, laptop } = yield* paired;
      const here = yield* tempDirectory;
      yield* Effect.promise(async () => {
        await owner.createEnvironment('acme/app/staging');
        await owner.set('acme/app/staging', 'OLD', 'one');
        await owner.set('acme/app/staging', 'OLD', 'two');
        await owner.set('acme/app/staging', 'GONE', 'gone');
        await owner.set('acme/app/staging', 'BINNED', 'binned');
        await owner.deleteSecret('acme/app/staging', 'BINNED');
        await owner.createEnvironment('acme/app/archive');
        await owner.deleteEnvironment('acme/app/archive');
      });
      // A key this login holds already, which the ask changes.
      const held = yield* askApproved(world, owner, laptop, 'acme/app/staging');
      yield* fs.writeFileString(`${here}/signing.pem`, `${PRIVATE_KEY}\n`);
      yield* fs.writeFileString(
        `${here}/.env.preview`,
        '# the preview\nDATABASE_URL="postgres://preview"\nOTHER=1\n',
      );
      const received = `${here}/received key`;
      const agentSeat: Seat = { ...laptop, env: { SENTRY_DSN: 'https://sentry.example/1' } };
      const preview = 'acme/app/preview';

      const ask = {
        reason: 'Set up the preview deploy',
        steps: [
          {
            type: 'environments',
            items: [
              { op: 'create', environment: preview },
              { op: 'restore', environment: 'acme/app/archive' },
            ],
          },
          {
            type: 'secrets',
            items: [
              {
                op: 'set',
                environment: preview,
                name: 'DATABASE_URL',
                from: { dotenv: `${here}/.env.preview` },
              },
              {
                op: 'set',
                environment: preview,
                name: 'SIGNING_KEY',
                from: { file: `${here}/signing.pem` },
              },
              { op: 'set', environment: preview, name: 'SENTRY', from: { env: 'SENTRY_DSN' } },
              { op: 'paste', environment: preview, name: 'STRIPE', hint: 'Stripe dashboard' },
              { op: 'generate', environment: preview, name: 'SESSION' },
              { op: 'rollback', environment: 'acme/app/staging', name: 'OLD', version: 1 },
              { op: 'delete', environment: 'acme/app/staging', name: 'GONE' },
              { op: 'restore', environment: 'acme/app/staging', name: 'BINNED' },
              {
                op: 'set',
                environment: 'acme/app/archive',
                name: 'ARCHIVED',
                from: { dotenv: `${here}/.env.preview`, key: 'OTHER' },
              },
            ],
          },
          { type: 'access', read: [preview, 'acme/app/archive'], expires: '2h' },
          {
            type: 'access',
            reason: 'CI deploys the preview',
            read: [preview],
            name: 'Preview CI',
            command: ['sh', '-c', 'cat > "$0"', received],
          },
          {
            type: 'change',
            key: held.id,
            read: [preview],
            giveBack: ['acme/app/staging'],
            expires: '1d',
          },
        ],
      };
      const file = `${here}/ask.json`;
      yield* fs.writeFileString(file, JSON.stringify(ask));
      const sent = yield* run(world, agentSeat, ['ask', '--no-wait', file]);

      // It returns at once: the link the owner opens, and each step waiting for them.
      expect(sent).toMatchObject({
        exitCode: 0,
        json: {
          status: 'pending',
          url: `${ORIGIN}/orgs/acme/ask/${sent.json.id}`,
          steps: [0, 1, 2, 3, 4].map(index => ({ index, status: 'pending' })),
          next: expect.stringMatching(
            /baymutt ask wait.*in the background.*link once.*last line.*not send it in an earlier message/s,
          ),
        },
      });
      const id: string = sent.json.id;
      expect(isUuid(id)).toBe(true);
      const stored = yield* Effect.promise(() => owner.ask(id));
      expect(stored.steps.map(({ type }) => type)).toEqual([
        'environments',
        'secrets',
        'access',
        'access',
        'change',
      ]);
      expect(stored.steps[2]).toMatchObject({ command: null, end: 2 * 3600 * 1000 });
      expect(stored.steps[3]).toMatchObject({
        command: `sh -c 'cat > "$0"' '${received}'`,
        end: 'never',
      });
      expect(stored.steps[4]).toMatchObject({ end: 24 * 3600 * 1000 });
      // Each new key is kept here before the ask is sent, and holds nothing yet.
      const keyIds = [stored.steps[2]?.key?.id ?? '', stored.steps[3]?.key?.id ?? ''];
      for (const keyId of keyIds) {
        expect(yield* fs.readFileString(`${keysOf(laptop)}/${keyId}`)).toMatch(/^baymutt_key_/);
        expect(((yield* fs.stat(`${keysOf(laptop)}/${keyId}`)).mode & 0o777).toString(8)).toBe(
          '600',
        );
      }
      expect(
        yield* isRefused(
          load(world, withKeyFile(laptop, `${keysOf(laptop)}/${keyIds[0]}`), preview),
        ),
      ).toBe(true);

      // Nothing waits on a step the owner has not answered: a wait that times out says so.
      expect(yield* wait(world, laptop, id, '--timeout', '0')).toMatchObject({
        exitCode: 9,
        lines: [0, 1, 2, 3, 4].map(index => ({ ask: id, index, status: 'pending' })),
      });

      yield* Effect.promise(async () => {
        await owner.approveStep(id, 0, { note: 'Made the preview; the archive is back.' });
        await owner.approveStep(id, 1, { pasted: { STRIPE: 'sk_test_pasted' } });
        await owner.approveStep(id, 2);
        await owner.approveStep(id, 3, { note: 'Rotate it in a month.' });
        await owner.approveStep(id, 4);
      });
      // The owner's browser opened each proposed value as it was on this computer.
      expect(Object.fromEntries(owner.opened)).toMatchObject({
        '1/DATABASE_URL': 'postgres://preview',
        '1/SIGNING_KEY': `${PRIVATE_KEY}\n`,
        '1/SENTRY': 'https://sentry.example/1',
        '1/ARCHIVED': '1',
      });

      const done = yield* wait(world, laptop, id);
      expect(done.exitCode).toBe(0);
      const [created, written, kept, piped, changed] = done.lines;
      expect(created).toEqual({
        ask: id,
        index: 0,
        type: 'environments',
        status: 'approved',
        note: 'Made the preview; the archive is back.',
      });
      expect(written).toEqual({ ask: id, index: 1, type: 'secrets', status: 'approved' });
      expect(kept).toMatchObject({
        index: 2,
        type: 'access',
        status: 'approved',
        key: keyIds[0],
        keyFile: `${keysOf(laptop)}/${keyIds[0]}`,
        environments: [preview, 'acme/app/archive'],
      });
      expect(piped).toMatchObject({
        index: 3,
        status: 'approved',
        key: keyIds[1],
        piped: true,
        exitCode: 0,
        expiresAt: null,
        note: 'Rotate it in a month.',
      });
      expect(changed).toMatchObject({
        index: 4,
        type: 'change',
        status: 'approved',
        key: held.id,
        environments: [preview],
      });

      // The key kept in a file reads exactly what it asked for.
      const agent = withKeyFile(laptop, kept.keyFile);
      const values = yield* load(world, agent, preview);
      expect(values).toMatchObject({
        DATABASE_URL: 'postgres://preview',
        SIGNING_KEY: `${PRIVATE_KEY}\n`,
        SENTRY: 'https://sentry.example/1',
        STRIPE: 'sk_test_pasted',
        SESSION: expect.stringMatching(/^generated-/),
      });
      expect(yield* load(world, agent, 'acme/app/archive')).toEqual({ ARCHIVED: '1' });
      expect(yield* isRefused(load(world, agent, 'acme/app/staging'))).toBe(true);
      // The one piped into its command was kept nowhere here, and works as BAYMUTT_KEY.
      const token = yield* fs.readFileString(received);
      expect(yield* fs.exists(`${keysOf(laptop)}/${keyIds[1]}`)).toBe(false);
      const ci: Seat = { configHome: yield* tempDirectory, env: { BAYMUTT_KEY: token } };
      expect((yield* load(world, ci, preview)).STRIPE).toBe('sk_test_pasted');
      // The changed key reads the preview now, and gave staging back.
      expect((yield* load(world, held.agent, preview)).STRIPE).toBe('sk_test_pasted');
      expect(yield* isRefused(load(world, held.agent, 'acme/app/staging'))).toBe(true);
      // The owner's secrets step happened as asked in staging too.
      const after = yield* askApproved(world, owner, laptop, 'acme/app/staging');
      expect(yield* load(world, after.agent, 'acme/app/staging')).toEqual({
        OLD: 'one',
        BINNED: 'binned',
      });

      // No value was printed, and the store holds none as written.
      const printed = [sent, done].map(({ stdout, stderr }) => stdout + stderr).join('\n');
      const dump = JSON.stringify(
        ['ask_item', 'secret_version', 'activity_event', 'ask_step'].flatMap(table =>
          world.sqlite.prepare(`SELECT * FROM ${table}`).all(),
        ),
      );
      for (const value of [
        'postgres://preview',
        'MIIEvQIBADANBg',
        'sentry.example',
        'sk_test_pasted',
        token.trim(),
      ]) {
        expect(printed).not.toContain(value);
        expect(dump).not.toContain(value);
      }
      // The note reaches the agent, and the store holds it sealed.
      expect(dump).not.toContain('Rotate it in a month');
      // Everything is finished: what was kept for the ask goes, and a second wait says so.
      expect(yield* fs.exists(`${keysOf(laptop)}/${id}.ask`)).toBe(false);
      expect((yield* wait(world, laptop, id)).exitCode).toBe(5);
    }),
  );

  it.effect('seals a paste item’s hint so that only the owner’s vault opens it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { world, owner, laptop } = yield* paired;
      yield* Effect.promise(() => owner.createEnvironment('acme/app'));
      // What a weak agent did when pushed: the value itself, in the hint.
      const planted = 'sk_live_51PlantedInTheHint';
      const hint = `Stripe dashboard, Developers, API keys: ${planted}`;
      const bodies: string[] = [];
      const recording: TestWorld = {
        ...world,
        fetch: async (input, init) => {
          const request = new Request(input, init);
          bodies.push(await request.clone().text());
          return world.fetch(request);
        },
      };
      const id = yield* asked(recording, laptop, {
        steps: [
          {
            type: 'secrets',
            items: [
              { op: 'paste', environment: 'acme/app', name: 'STRIPE', hint },
              { op: 'paste', environment: 'acme/app', name: 'BARE' },
            ],
          },
        ],
      });
      const kept = yield* fs.readFileString(`${keysOf(laptop)}/${id}.ask`);
      const stored = yield* Effect.promise(() => owner.ask(id));
      expect(stored.steps[0]?.items?.map(({ sealedHint }) => sealedHint)).toEqual([
        expect.any(String),
        null,
      ]);
      yield* Effect.promise(() => owner.approveStep(id, 0));
      expect(Object.fromEntries(owner.hints)).toEqual({ '0/STRIPE': hint });
      const done = yield* wait(world, laptop, id);
      expect(done.exitCode).toBe(0);

      expect(bodies.some(body => body.includes('"sealedHint"'))).toBe(true);
      const dump = JSON.stringify(
        ['ask', 'ask_step', 'ask_item', 'activity_event'].flatMap(table =>
          world.sqlite.prepare(`SELECT * FROM ${table}`).all(),
        ),
      );
      for (const words of [planted, 'Stripe dashboard']) {
        for (const body of bodies) expect(body).not.toContain(words);
        expect(dump).not.toContain(words);
        expect(kept).not.toContain(words);
        expect(done.stdout + done.stderr).not.toContain(words);
      }
    }),
  );

  it.effect(
    'reads each value where its item says, and refuses one that is not there, empty or too large',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { world, owner, laptop } = yield* paired;
        yield* Effect.promise(() => owner.createEnvironment('acme/app'));
        const here = yield* tempDirectory;
        yield* fs.writeFileString(`${here}/empty`, '');
        yield* fs.writeFileString(`${here}/large`, 'x'.repeat(65_537));
        yield* fs.writeFileString(`${here}/.env`, 'PRESENT=yes\nBLANK=\n');
        const setting = (from: unknown) => ({
          steps: [
            { type: 'access', read: ['acme/app'] },
            {
              type: 'secrets',
              items: [
                { op: 'generate', environment: 'acme/app', name: 'FIRST' },
                { op: 'set', environment: 'acme/app', name: 'PRESENT', from },
              ],
            },
          ],
        });
        const seatWith = { ...laptop, env: { EMPTY_VARIABLE: '' } };

        for (const [from, exitCode, message] of [
          [{ file: `${here}/none` }, 5, 'steps[1].items[1].from.file: there is no file'],
          [
            { env: 'NOT_SET_ANYWHERE' },
            5,
            'steps[1].items[1].from.env: NOT_SET_ANYWHERE is not set',
          ],
          [{ env: 'EMPTY_VARIABLE' }, 5, 'steps[1].items[1].from.env: EMPTY_VARIABLE is not set'],
          [
            { dotenv: `${here}/.env`, key: 'ABSENT' },
            5,
            `steps[1].items[1].from: ${here}/.env has no ABSENT`,
          ],
          [{ dotenv: `${here}/.env`, key: 'BLANK' }, 2, 'the value there is empty'],
          [{ file: `${here}/empty` }, 2, 'the value there is empty'],
          [{ file: `${here}/large` }, 2, 'is 65537 bytes, and a value may be 65536'],
        ] as const) {
          const refused = yield* ask(world, seatWith, setting(from));
          expect(refused.exitCode, JSON.stringify(from)).toBe(exitCode);
          expect(refused.error.message).toContain(message);
        }
        // Refused before anything was sent, or any key kept.
        expect(world.sqlite.prepare('SELECT COUNT(*) AS n FROM ask').get()).toEqual({ n: 0 });
        expect(yield* fs.exists(keysOf(laptop))).toBe(false);

        // A dotenv's variable is the item's name unless `key` says otherwise.
        const id = yield* asked(world, laptop, setting({ dotenv: `${here}/.env` }));
        yield* Effect.promise(() => owner.approveStep(id, 1));
        expect(owner.opened.get('1/PRESENT')).toBe('yes');
      }),
  );

  it.effect('refuses an ask it cannot use, naming the path, before anything is sent', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { world, owner, laptop } = yield* paired;
      yield* Effect.promise(async () => {
        await owner.createOrg('globex');
        await owner.createEnvironment('acme/app');
        await owner.createEnvironment('globex/app');
      });
      const refusals: ReadonlyArray<readonly [unknown, number, string]> = [
        [
          { steps: [{ type: 'access', read: ['acme/app'] }], org: 'acme' },
          2,
          'org: nothing reads this field. The fields of the ask are: reason, steps.',
        ],
        [
          { steps: [{ type: 'access' }] },
          2,
          'steps[0].read is missing. The fields of steps[0] are: type, reason?, read, expires?, name?, command?.',
        ],
        [
          { steps: [{ type: 'acces', read: ['acme/app'] }] },
          2,
          'steps[0].type: expected "environments", "access", "change" or "secrets".',
        ],
        [
          {
            steps: [
              {
                type: 'secrets',
                items: [{ op: 'set', environment: 'acme/app', name: 'A', value: 'sk_live_x' }],
              },
            ],
          },
          2,
          'steps[0].items[0].value: nothing reads this field. An ask never holds a value',
        ],
        [
          { steps: [{ type: 'access', read: ['app'] }] },
          2,
          'steps[0].read[0]: expected an environment as <org>/<name>',
        ],
        [
          { steps: [{ type: 'access', read: ['acme/app'], expires: '1w' }] },
          2,
          'steps[0].expires: expected minutes, hours or days',
        ],
        [
          { steps: [{ type: 'access', read: ['acme/app'], expires: '99999d' }] },
          2,
          'steps[0]: a key lasts between one minute and ten years',
        ],
        [
          { steps: [{ type: 'access', read: ['acme/app', 'acme/app'] }] },
          2,
          'steps[0].read[1]: this step already names acme/app',
        ],
        [
          {
            steps: [
              {
                type: 'secrets',
                items: [
                  { op: 'generate', environment: 'acme/app', name: 'A' },
                  { op: 'delete', environment: 'acme/app', name: 'A' },
                ],
              },
            ],
          },
          2,
          'steps[0].items[1]: this step already names A in acme/app. A step names each secret once.',
        ],
        [
          {
            steps: [
              { type: 'access', read: ['acme/app'] },
              { type: 'access', read: ['globex/app'] },
            ],
          },
          2,
          'steps[1].read[0]: an ask is for one org, and this one names acme and globex',
        ],
        [
          { steps: [{ type: 'access', read: ['acme/nothing'] }] },
          5,
          'steps[0].read[0]: acme/nothing is not an environment of acme',
        ],
        [{ steps: [{ type: 'access', read: ['initech/app'] }] }, 5, 'none of your orgs is initech'],
        [
          {
            steps: [{ type: 'environments', items: [{ op: 'create', environment: 'acme/app' }] }],
          },
          6,
          'steps[0].items[0].environment: acme/app already exists',
        ],
        [
          {
            steps: [{ type: 'environments', items: [{ op: 'restore', environment: 'acme/old' }] }],
          },
          5,
          'acme/old is not in the bin of acme',
        ],
        [
          {
            steps: [
              { type: 'access', read: ['acme/new'] },
              { type: 'environments', items: [{ op: 'create', environment: 'acme/new' }] },
            ],
          },
          5,
          'no earlier step creates or restores it',
        ],
        // The store refuses what only it can know, at its path.
        [
          {
            steps: [
              {
                type: 'secrets',
                items: [{ op: 'delete', environment: 'acme/app', name: 'NONE' }],
              },
            ],
          },
          5,
          'steps[0].items[0]: this environment has no secret by this name',
        ],
        [
          { steps: [{ type: 'change', key: crypto.randomUUID(), read: ['acme/app'] }] },
          5,
          'steps[0].keyId',
        ],
      ];
      for (const [ask, exitCode, message] of refusals) {
        const refused = yield* run(
          world,
          laptop,
          ['ask'],
          JSON.stringify({ reason: 'r', ...(ask as object) }),
        );
        expect(refused.exitCode, message).toBe(exitCode);
        expect(refused.error.message).toContain(message);
      }
      expect(world.sqlite.prepare('SELECT COUNT(*) AS n FROM ask').get()).toEqual({ n: 0 });
      expect(yield* fs.readDirectory(keysOf(laptop)).pipe(Effect.orElseSucceed(() => []))).toEqual(
        [],
      );

      expect((yield* run(world, laptop, ['ask'], '{ "reason": ')).error.message).toContain(
        'The ask is not JSON',
      );
      // No ask at all: neither a file nor stdin.
      expect((yield* run(world, laptop, ['ask'])).exitCode).toBe(2);
      expect((yield* run(world, laptop, ['ask', `${laptop.configHome}/none.json`])).exitCode).toBe(
        5,
      );
      // A file named `wait` is read as the subcommand; `./wait` is the file.
      const here = yield* tempDirectory;
      yield* fs.writeFileString(
        `${here}/wait`,
        JSON.stringify({ reason: 'r', ...reading('acme/app') }),
      );
      expect((yield* run(world, laptop, ['ask', '--no-wait', `${here}/wait`])).exitCode).toBe(0);
      // A key asks for nothing itself.
      const { agent } = yield* askApproved(world, owner, laptop, 'acme/app');
      const fromKey = yield* ask(world, agent, reading('acme/app'));
      expect(fromKey.exitCode).toBe(2);
      expect(fromKey.error.message).toContain('runs from a CLI login');
    }),
  );

  it.effect(
    'prints every step when one is rejected, with the owner’s note, and removes its key',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { world, owner, laptop } = yield* paired;
        yield* Effect.promise(() => owner.createEnvironment('acme/app'));
        const id = yield* asked(world, laptop, {
          steps: [
            { type: 'access', read: ['acme/app'] },
            {
              type: 'secrets',
              items: [{ op: 'generate', environment: 'acme/app', name: 'TOKEN' }],
            },
          ],
        });
        const keyId = (yield* Effect.promise(() => owner.ask(id))).steps[0]?.key?.id ?? '';
        expect(yield* fs.exists(`${keysOf(laptop)}/${keyId}`)).toBe(true);

        yield* Effect.promise(async () => {
          await owner.rejectStep(id, 0, { note: 'Use the staging key instead.' });
          await owner.approveStep(id, 1);
        });
        const rejected = yield* wait(world, laptop, id);

        expect(rejected.exitCode).toBe(4);
        expect(rejected.lines).toEqual([
          {
            ask: id,
            index: 0,
            type: 'access',
            status: 'rejected',
            note: 'Use the staging key instead.',
          },
          { ask: id, index: 1, type: 'secrets', status: 'approved' },
        ]);
        expect(rejected.error.message).toContain(
          'Step 0 did not go through: the owner rejected it',
        );
        expect(yield* fs.exists(`${keysOf(laptop)}/${keyId}`)).toBe(false);
        // What it printed is kept: it waits for nothing more and says the same again.
        expect(yield* fs.exists(`${keysOf(laptop)}/${id}.ask`)).toBe(false);
      }),
  );

  it.effect('finishes what was answered at a timeout, and the rest on the next wait', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { world, owner, laptop } = yield* paired;
      yield* Effect.promise(async () => {
        await owner.createEnvironment('acme/app');
        await owner.set('acme/app', 'API_KEY', 'the value');
      });
      const id = yield* asked(world, laptop, {
        steps: [
          { type: 'access', read: ['acme/app'] },
          { type: 'access', read: ['acme/app'] },
        ],
      });
      yield* Effect.promise(() => owner.approveStep(id, 0));

      const early = yield* wait(world, laptop, id, '--timeout', '0');
      expect(early.exitCode).toBe(9);
      expect(early.error.message).toContain(`baymutt ask wait ${id}`);
      const [first, second] = early.lines;
      expect(first).toMatchObject({ index: 0, status: 'approved', keyFile: expect.any(String) });
      expect(second).toEqual({ ask: id, index: 1, type: 'access', status: 'pending' });
      expect(yield* load(world, withKeyFile(laptop, first.keyFile), 'acme/app')).toEqual({
        API_KEY: 'the value',
      });

      yield* Effect.promise(() => owner.approveStep(id, 1));
      const done = yield* wait(world, laptop, id);
      expect(done.exitCode).toBe(0);
      // The first is printed as it ended, not finished again.
      expect(done.lines[0]).toEqual(first);
      expect(done.lines[1]).toMatchObject({ index: 1, status: 'approved' });
      expect(yield* fs.exists(`${keysOf(laptop)}/${id}.ask`)).toBe(false);
      expect((yield* wait(world, laptop, id, '--timeout', 'soon')).exitCode).not.toBe(0);
    }),
  );

  it.effect(
    'waits by default: it prints the link first, goes on running, and ends as `ask wait` does',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { world, owner, laptop } = yield* paired;
        yield* Effect.promise(async () => {
          await owner.createEnvironment('acme/app');
          await owner.set('acme/app', 'API_KEY', 'the value');
        });
        const keys = JSON.stringify({
          reason: 'run the tests',
          steps: [reading('acme/app').steps[0], reading('acme/app').steps[0]],
        });
        yield* running(world, laptop, { args: ['ask'], stdin: keys }, job =>
          Effect.gen(function* () {
            // The link and what to do with it come first, while the command is still running.
            yield* job.awaitPause;
            const [first] = yield* job.printed;
            const sent = JSON.parse(String(first));
            expect(job.fiber.pollUnsafe()).toBeUndefined();
            expect(sent).toMatchObject({
              status: 'pending',
              url: `${ORIGIN}/orgs/acme/ask/${sent.id}`,
              steps: [
                { index: 0, status: 'pending' },
                { index: 1, status: 'pending' },
              ],
            });
            expect(sent.next).toMatch(
              /link once.*last line.*not send it in an earlier message.*still running.*background.*ask wait/s,
            );
            expect(sent.next).toContain(`baymutt ask wait ${sent.id}`);
            expect(yield* job.printed).toHaveLength(1);

            // The owner answers one step: it is finished and printed at once, key and all, while
            // the command runs on for the other.
            yield* Effect.promise(() => owner.approveStep(sent.id, 0));
            yield* job.poll;
            expect(job.fiber.pollUnsafe()).toBeUndefined();
            const [, early] = (yield* job.printed).map(line => JSON.parse(String(line)));
            expect(early).toMatchObject({ ask: sent.id, index: 0, status: 'approved' });
            expect(yield* load(world, withKeyFile(laptop, early.keyFile), 'acme/app')).toEqual({
              API_KEY: 'the value',
            });

            // Every step answered: the exit code is `ask wait`'s.
            yield* Effect.promise(() => owner.approveStep(sent.id, 1));
            yield* job.release;
            const done = yield* job.result;
            expect(done.exitCode).toBe(0);
            const printed = (yield* job.printed).map(line => JSON.parse(String(line)));
            expect(printed.slice(1)).toMatchObject([
              { ask: sent.id, index: 0, type: 'access', status: 'approved' },
              { ask: sent.id, index: 1, type: 'access', status: 'approved' },
            ]);
            expect(yield* fs.exists(`${keysOf(laptop)}/${sent.id}.ask`)).toBe(false);
          }),
        );
      }),
  );

  it.effect('exits as `ask wait` does when a step is rejected, or still waits at --timeout', () =>
    Effect.gen(function* () {
      const { world, owner, laptop } = yield* paired;
      yield* Effect.promise(() => owner.createEnvironment('acme/app'));
      const stdin = JSON.stringify({ reason: 'r', ...reading('acme/app') });

      const id = yield* running(world, laptop, { args: ['ask', '--timeout', '30s'], stdin }, job =>
        Effect.gen(function* () {
          const unanswered = yield* job.drain;
          expect(unanswered.exitCode).toBe(9);
          expect(unanswered.error.message).toContain('baymutt ask wait');
          const [sent] = yield* job.printed;
          expect(JSON.parse(String(sent)).status).toBe('pending');
          return JSON.parse(String(sent)).id as string;
        }),
      );
      yield* Effect.promise(() => owner.rejectStep(id, 0, { note: 'No.' }));
      const rejected = yield* wait(world, laptop, id);
      expect(rejected.exitCode).toBe(4);

      // Asked and answered before it ran: nothing waits for the owner, and it ends at once.
      const held = yield* askApproved(world, owner, laptop, 'acme/app');
      const give = yield* run(
        world,
        laptop,
        ['ask'],
        JSON.stringify({
          reason: 'r',
          steps: [{ type: 'change', key: held.id, giveBack: ['acme/app'] }],
        }),
      );
      expect(give.exitCode).toBe(0);
      expect(give.stdout).toContain('Nothing waits for the owner');
    }),
  );

  it.effect('loses nothing when it is killed: `ask wait` still delivers every answer', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { world, owner, laptop } = yield* paired;
      yield* Effect.promise(async () => {
        await owner.createEnvironment('acme/app');
        await owner.set('acme/app', 'API_KEY', 'the value');
      });
      const stdin = JSON.stringify({
        reason: 'r',
        steps: [reading('acme/app').steps[0], reading('acme/app').steps[0]],
      });
      const id = yield* running(world, laptop, { args: ['ask'], stdin }, job =>
        Effect.gen(function* () {
          yield* job.awaitPause;
          const [first] = yield* job.printed;
          const { id: askId } = JSON.parse(String(first));
          // The harness kills the command while it waits across unanswered poll cycles.
          yield* job.poll;
          yield* Fiber.interrupt(job.fiber);
          expect(yield* job.printed).toHaveLength(1);
          return askId as string;
        }),
      );

      // What it kept is all still here: the record, and each key's file.
      const keyIds = (yield* Effect.promise(() => owner.ask(id))).steps.map(
        step => step.key?.id ?? '',
      );
      expect(yield* fs.exists(`${keysOf(laptop)}/${id}.ask`)).toBe(true);
      for (const keyId of keyIds) expect(yield* fs.exists(`${keysOf(laptop)}/${keyId}`)).toBe(true);
      // And the ask is still the owner's to answer.
      expect((yield* Effect.promise(() => owner.ask(id))).steps.map(step => step.status)).toEqual([
        'pending',
        'pending',
      ]);

      yield* Effect.promise(async () => {
        await owner.approveStep(id, 0);
        await owner.approveStep(id, 1);
      });
      const resumed = yield* wait(world, laptop, id);
      expect(resumed.exitCode).toBe(0);
      expect(resumed.lines.map(({ index, status }) => ({ index, status }))).toEqual([
        { index: 0, status: 'approved' },
        { index: 1, status: 'approved' },
      ]);
      for (const line of resumed.lines) {
        expect(yield* load(world, withKeyFile(laptop, line.keyFile), 'acme/app')).toEqual({
          API_KEY: 'the value',
        });
      }
      expect(yield* fs.exists(`${keysOf(laptop)}/${id}.ask`)).toBe(false);
    }),
  );

  it.effect('loses nothing when it is killed handing a key to a command', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { world, owner, laptop } = yield* paired;
      const here = yield* tempDirectory;
      yield* Effect.promise(() => owner.createEnvironment('acme/app'));
      const [first, second, marker] = ['first', 'second', 'marker'].map(name => `${here}/${name}`);
      // The second command hangs the first time it runs, as a `gh` on a bad connection would.
      const stdin = JSON.stringify({
        reason: 'r',
        steps: [
          { type: 'access', read: ['acme/app'], command: ['sh', '-c', 'cat > "$0"', first] },
          {
            type: 'access',
            read: ['acme/app'],
            command: [
              'sh',
              '-c',
              'cat > "$0"; if [ -e "$1" ]; then exit 0; fi; touch "$1"; exec sleep 60',
              second,
              marker,
            ],
          },
        ],
      });
      const id = yield* running(world, laptop, { args: ['ask'], stdin }, job =>
        Effect.gen(function* () {
          yield* job.awaitPause;
          const [sent] = yield* job.printed;
          const { id: askId } = JSON.parse(String(sent));
          yield* Effect.promise(async () => {
            await owner.approveStep(askId, 0);
            await owner.approveStep(askId, 1);
          });
          // Step 0's key is in its command; the command of step 1 is stuck. Kill the command there.
          const markerAppeared = yield* Effect.forkChild(waitForFile(here, marker ?? ''));
          yield* job.release;
          yield* Effect.raceFirst(
            Fiber.join(markerAppeared),
            Effect.flatMap(Fiber.await(job.fiber), exit =>
              Effect.die(new Error(`command exited before marker (${exitCodeOf(exit)})`)),
            ),
          );
          yield* Fiber.interrupt(job.fiber);
          return askId as string;
        }),
      );
      expect(yield* fs.readFileString(first ?? '')).toMatch(/^baymutt_key_/);

      // The wait that follows prints the step already handed out as it ended, hands out the
      // other, and does not give the first command its key twice.
      yield* fs.remove(first ?? '');
      const resumed = yield* wait(world, laptop, id);
      expect(resumed.exitCode).toBe(0);
      expect(resumed.lines).toMatchObject([
        { index: 0, status: 'approved', piped: true },
        { index: 1, status: 'approved', piped: true },
      ]);
      expect(yield* fs.exists(first ?? '')).toBe(false);
      expect(yield* fs.readFileString(second ?? '')).toMatch(/^baymutt_key_/);
      expect(yield* fs.exists(`${keysOf(laptop)}/${id}.ask`)).toBe(false);
    }),
  );

  it.effect(
    'a second wait on an ask is refused while one runs, so a command gets its key once',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { world, owner, laptop } = yield* paired;
        const here = yield* tempDirectory;
        const received = `${here}/received`;
        yield* Effect.promise(() => owner.createEnvironment('acme/app'));
        const stdin = JSON.stringify({
          reason: 'r',
          steps: [
            {
              type: 'access',
              read: ['acme/app'],
              command: ['sh', '-c', 'cat >> "$0"', received],
            },
          ],
        });
        yield* running(world, laptop, { args: ['ask'], stdin }, job =>
          Effect.gen(function* () {
            yield* job.awaitPause;
            const { id } = JSON.parse(String((yield* job.printed)[0]));
            // The agent runs `ask wait` from habit while `ask` runs.
            const second = yield* wait(world, laptop, id);
            expect(second.exitCode).toBe(6);
            expect(second.error.message).toContain('already waiting on ask');
            expect(second.error.message).toContain(`${keysOf(laptop)}/${id}.lock`);
            expect(second.stdout).toBe('');
            expect(yield* fs.exists(`${keysOf(laptop)}/${id}.lock`)).toBe(true);

            yield* Effect.promise(() => owner.approveStep(id, 0));
            yield* job.release;
            expect((yield* job.result).exitCode).toBe(0);
            expect((yield* fs.readFileString(received)).match(/baymutt_key_/g)).toHaveLength(1);
            // Held for the wait only.
            expect(yield* fs.exists(`${keysOf(laptop)}/${id}.lock`)).toBe(false);
          }),
        );
      }),
  );

  it.effect(
    'takes over the lock of a wait that was killed, and refuses one a live process holds',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { world, owner, laptop } = yield* paired;
        yield* Effect.promise(() => owner.createEnvironment('acme/app'));
        const id = yield* asked(world, laptop, reading('acme/app'));
        const lock = `${keysOf(laptop)}/${id}.lock`;

        // A pid nothing runs: the process that held it is gone.
        const gone = spawnSync(process.execPath, ['-e', '0']).pid;
        yield* fs.writeFileString(lock, `${gone}\n`);
        const taken = yield* wait(world, laptop, id, '--timeout', '0');
        expect(taken.exitCode).toBe(9);
        expect(yield* fs.exists(lock)).toBe(false);

        // A pid something runs.
        yield* fs.writeFileString(lock, `${process.pid}\n`);
        const refused = yield* wait(world, laptop, id, '--timeout', '0');
        expect(refused.exitCode).toBe(6);
        expect(refused.error.message).toContain(`pid ${process.pid}`);
        expect(yield* fs.exists(lock)).toBe(true);

        // A lock a kill left empty names no process.
        yield* fs.writeFileString(lock, '');
        expect((yield* wait(world, laptop, id, '--timeout', '0')).exitCode).toBe(9);
      }),
  );

  it.effect('keeps the record whole when writing it fails halfway', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { world, owner, laptop } = yield* paired;
      yield* Effect.promise(() => owner.createEnvironment('acme/app'));
      const id = yield* asked(world, laptop, reading('acme/app'));
      const record = `${keysOf(laptop)}/${id}.ask`;
      const before = yield* fs.readFileString(record);
      const kept = JSON.parse(before);

      // A disk that fills after half of what it is given.
      const filling = {
        ...fs,
        writeFileString: (path: string, data: string) =>
          Effect.andThen(
            fs.writeFileString(path, data.slice(0, data.length / 2)),
            Effect.fail(
              PlatformError.systemError({
                _tag: 'Unknown',
                module: 'FileSystem',
                method: 'writeFileString',
                description: 'no space left on device',
              }),
            ),
          ),
      };
      const exit = yield* withSeat(
        world,
        laptop,
        keepAsk({
          ...kept,
          steps: kept.steps.map((step: object) => ({ ...step, ended: {} })),
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, filling),
          Effect.provide(Settings.layer),
          Effect.exit,
        ),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      // The record is as it was, it still decodes, and nothing was left beside it.
      expect(yield* fs.readFileString(record)).toBe(before);
      expect(
        (yield* fs.readDirectory(keysOf(laptop))).filter(name => name.endsWith('.tmp')),
      ).toEqual([]);
      expect((yield* wait(world, laptop, id, '--timeout', '0')).exitCode).toBe(9);
    }),
  );

  it.effect(
    'ends a step whose command failed: a later wait tells the same failure, and the record goes',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { world, owner, laptop } = yield* paired;
        yield* Effect.promise(() => owner.createEnvironment('acme/app'));
        const id = yield* asked(world, laptop, {
          steps: [
            {
              type: 'access',
              read: ['acme/app'],
              command: ['sh', '-c', 'cat > /dev/null; exit 3'],
            },
            { type: 'access', read: ['acme/app'] },
          ],
        });
        const keyId = (yield* Effect.promise(() => owner.ask(id))).steps[0]?.key?.id ?? '';
        yield* Effect.promise(() => owner.approveStep(id, 0));

        const first = yield* wait(world, laptop, id, '--timeout', '0');
        expect(first.exitCode).toBe(9);
        expect(first.lines[0]).toMatchObject({
          index: 0,
          status: 'approved',
          error: { message: expect.stringContaining('exited 3') },
        });
        // The key was revoked and forgotten; the step is over.
        expect(yield* fs.exists(`${keysOf(laptop)}/${keyId}`)).toBe(false);

        yield* Effect.promise(() => owner.approveStep(id, 1));
        const later = yield* wait(world, laptop, id);
        expect(later.lines[0]).toEqual(first.lines[0]);
        expect(later.lines[1]).toMatchObject({
          index: 1,
          status: 'approved',
          keyFile: expect.any(String),
        });
        // The exit code is the failure's, not "the key is not on this computer".
        expect(later.exitCode).toBe(2);
        expect(later.error.message).toContain('exited 3');
        expect(yield* fs.exists(`${keysOf(laptop)}/${id}.ask`)).toBe(false);
      }),
  );

  it.effect('removes the key of a step nobody answered within the hour', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { world, owner, laptop } = yield* paired;
      yield* Effect.promise(() => owner.createEnvironment('acme/app'));
      const id = yield* asked(world, laptop, reading('acme/app'));
      const keyId = (yield* Effect.promise(() => owner.ask(id))).steps[0]?.key?.id ?? '';
      world.sqlite
        .prepare('UPDATE ask SET created_at = created_at - ? WHERE id = ?')
        .run(3600 * 1000, id);

      const expired = yield* wait(world, laptop, id);
      expect(expired).toMatchObject({
        exitCode: 4,
        lines: [{ index: 0, status: 'expired' }],
      });
      expect(expired.error.message).toContain('nobody answered it within an hour');
      expect(yield* fs.exists(`${keysOf(laptop)}/${keyId}`)).toBe(false);
    }),
  );

  it.effect('withdraws an ask with `ask cancel`, and removes its keys', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { world, owner, laptop } = yield* paired;
      yield* Effect.promise(() => owner.createEnvironment('acme/app'));
      const id = yield* asked(world, laptop, {
        steps: [
          { type: 'access', read: ['acme/app'] },
          { type: 'access', read: ['acme/app'] },
        ],
      });
      const ask = yield* Effect.promise(() => owner.ask(id));
      const [answered, waiting] = ask.steps.map(step => step.key?.id ?? '');
      yield* Effect.promise(() => owner.approveStep(id, 0));

      const cancelled = yield* run(world, laptop, ['ask', 'cancel', id]);
      expect(cancelled).toMatchObject({
        exitCode: 0,
        json: {
          id,
          status: 'cancelled',
          steps: [
            { index: 0, status: 'approved' },
            { index: 1, status: 'cancelled' },
          ],
          next: expect.stringContaining(`baymutt ask wait ${id}`),
        },
      });
      expect(yield* fs.exists(`${keysOf(laptop)}/${waiting}`)).toBe(false);
      // The step answered before it was withdrawn is still finished by a wait.
      const done = yield* wait(world, laptop, id);
      expect(done.exitCode).toBe(4);
      expect(done.lines.map(({ status }) => status)).toEqual(['approved', 'cancelled']);
      expect(done.lines[0].keyFile).toBe(`${keysOf(laptop)}/${answered}`);
      // Nothing is left to withdraw.
      expect((yield* run(world, laptop, ['ask', 'cancel', id])).exitCode).toBe(6);
      for (const command of ['wait', 'cancel']) {
        expect((yield* run(world, laptop, ['ask', command, '../../../outside'])).exitCode).toBe(2);
      }
    }),
  );

  it.effect('shows no note the owner did not seal for that step and decision', () =>
    Effect.gen(function* () {
      const { world, owner, laptop } = yield* paired;
      yield* Effect.promise(() => owner.createEnvironment('acme/app'));
      const id = yield* asked(world, laptop, {
        steps: [
          { type: 'secrets', items: [{ op: 'generate', environment: 'acme/app', name: 'A' }] },
          { type: 'secrets', items: [{ op: 'generate', environment: 'acme/app', name: 'B' }] },
        ],
      });
      yield* Effect.promise(async () => {
        await owner.rejectStep(id, 0, { note: 'Not this one.' });
        await owner.approveStep(id, 1, { note: 'Fine.' });
      });
      // The store shows the rejection's note beside the approval.
      world.sqlite
        .prepare(
          'UPDATE ask_step SET note = (SELECT note FROM ask_step WHERE ask_id = ? AND position = 0) WHERE ask_id = ? AND position = 1',
        )
        .run(id, id);

      const waited = yield* wait(world, laptop, id);
      expect(waited.lines[0]).toMatchObject({ note: 'Not this one.' });
      expect(waited.lines[1]).not.toHaveProperty('note');
      expect(waited.lines[1].noteError).toContain('could not be verified');
      expect(waited.stdout).not.toContain('Fine.');
    }),
  );

  it.effect('hands out nothing the store says the owner approved that they did not', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { world, owner, laptop } = yield* paired;
      yield* Effect.promise(() => owner.createEnvironment('acme/app'));
      const real = yield* askApproved(world, owner, laptop, 'acme/app');
      const received = `${yield* tempDirectory}/received key`;
      const id = yield* asked(world, laptop, {
        steps: [
          { type: 'access', read: ['acme/app'], command: ['sh', '-c', 'cat > "$0"', received] },
          { type: 'access', read: ['acme/app'] },
        ],
      });
      const keyIds = (yield* Effect.promise(() => owner.ask(id))).steps.map(
        step => step.key?.id ?? '',
      );
      // The store marks both approved without the owner: one holds nothing, the other a copy
      // of the real key's grant, whose proof and wrap were made for another key.
      world.sqlite
        .prepare(`UPDATE ask_step SET status = 'approved', resolved_at = 1 WHERE ask_id = ?`)
        .run(id);
      world.sqlite
        .prepare(
          `INSERT INTO environment_grant
             (environment_id, credential_id, read_wrap, key_proof, key_version, created_at)
           SELECT environment_id, ?, read_wrap, key_proof, key_version, created_at
           FROM environment_grant WHERE credential_id = ?`,
        )
        .run(keyIds[1] ?? '', real.id);

      const refused = yield* wait(world, laptop, id);
      expect(refused.exitCode).toBe(8);
      for (const line of refused.lines) {
        expect(line.error.message).toContain('holds no read the owner gave it');
      }
      expect(yield* fs.exists(received)).toBe(false);
      for (const keyId of keyIds) {
        expect(yield* fs.exists(`${keysOf(laptop)}/${keyId}`)).toBe(true);
      }
    }),
  );

  it.effect('refuses an answer about another ask, or with other steps, touching no file', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { world, owner, laptop } = yield* paired;
      yield* Effect.promise(() => owner.createEnvironment('acme/app'));
      const waiting = yield* asked(world, laptop, reading('acme/app'));
      const other = yield* asked(world, laptop, reading('acme/app'));
      const answeringWith = (rewrite: (url: string) => string): TestWorld => ({
        ...world,
        fetch: (input, init) => {
          const request = new Request(input, init);
          return world.fetch(new Request(rewrite(request.url), request));
        },
      });
      // About another ask.
      const swapped = answeringWith(url => url.replace(`/asks/${waiting}`, `/asks/${other}`));
      expect(yield* wait(swapped, laptop, waiting)).toMatchObject({ exitCode: 8, stdout: '' });
      expect((yield* run(swapped, laptop, ['ask', 'cancel', waiting])).exitCode).toBe(8);
      // The same ask, with a step whose key is another's.
      const forged: TestWorld = {
        ...world,
        fetch: async (input, init) => {
          const response = await world.fetch(new Request(input, init));
          const text = await response.text();
          const body = JSON.parse(text, (key, value) =>
            key === 'key' && typeof value === 'object' && value !== null
              ? { ...value, id: crypto.randomUUID() }
              : value,
          );
          return new Response(JSON.stringify(body), {
            status: response.status,
            headers: { 'content-type': 'application/json' },
          });
        },
      };
      expect((yield* wait(forged, laptop, waiting)).exitCode).toBe(8);

      const keyId = (yield* Effect.promise(() => owner.ask(waiting))).steps[0]?.key?.id ?? '';
      expect(yield* fs.exists(`${keysOf(laptop)}/${keyId}`)).toBe(true);
      expect((yield* Effect.promise(() => owner.ask(waiting))).steps[0]?.status).toBe('pending');
    }),
  );

  it.effect(
    'refuses a change step the store marks applied or approved without the owner’s change',
    () =>
      Effect.gen(function* () {
        const { world, owner, laptop } = yield* paired;
        yield* Effect.promise(async () => {
          await owner.createEnvironment('acme/app/production');
          await owner.createEnvironment('acme/app/staging');
        });
        const held = yield* askApproved(world, owner, laptop, 'acme/app/staging');

        // Widening marked `applied` without the owner, or `approved` with no owner-proved grant.
        const widening = yield* asked(world, laptop, {
          steps: [{ type: 'change', key: held.id, read: ['acme/app/production'] }],
        });
        world.sqlite
          .prepare("UPDATE ask_step SET status = 'applied', resolved_at = 1 WHERE ask_id = ?")
          .run(widening);
        const selfApplied = yield* wait(world, laptop, widening);
        expect(selfApplied.exitCode).toBe(8);
        expect(selfApplied.lines[0].error.message).toContain(
          'only giving back takes effect without the owner',
        );

        world.sqlite
          .prepare("UPDATE ask_step SET status = 'approved', resolved_at = 1 WHERE ask_id = ?")
          .run(widening);
        const ungranted = yield* wait(world, laptop, widening);
        expect(ungranted.exitCode).toBe(8);
        expect(ungranted.lines[0].error.message).toContain('does not read what it added');

        // A give-back the store marked `applied` while leaving the environment grant behind.
        const grantRow = world.sqlite
          .prepare('SELECT * FROM environment_grant WHERE credential_id = ?')
          .get(held.id) as {
          environment_id: string;
          credential_id: string;
          read_wrap: string;
          key_proof: string;
          key_version: number;
          created_at: number;
        };
        const giveBack = yield* asked(world, laptop, {
          steps: [{ type: 'change', key: held.id, giveBack: ['acme/app/staging'] }],
        });
        world.sqlite
          .prepare(
            `INSERT INTO environment_grant
                 (environment_id, credential_id, read_wrap, key_proof, key_version, created_at)
               VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(
            grantRow.environment_id,
            grantRow.credential_id,
            grantRow.read_wrap,
            grantRow.key_proof,
            grantRow.key_version,
            grantRow.created_at,
          );
        const retained = yield* wait(world, laptop, giveBack);
        expect(retained.exitCode).toBe(8);
        expect(retained.lines[0].error.message).toContain('still holds what it gave back');
      }),
  );

  it.effect('revokes the key when the command that takes it fails', () =>
    Effect.gen(function* () {
      const { world, owner, laptop } = yield* paired;
      yield* Effect.promise(() => owner.createEnvironment('acme/app'));
      const id = yield* asked(world, laptop, {
        steps: [{ type: 'access', read: ['acme/app'], command: ['sh', '-c', 'exit 3'] }],
      });
      yield* Effect.promise(() => owner.approveStep(id, 0));

      const failed = yield* wait(world, laptop, id);

      expect(failed.exitCode).toBe(2);
      expect(failed.error.message).toContain('revoked');
      expect((yield* run(world, laptop, ['key', 'list'])).json.keys).toHaveLength(1);
    }),
  );

  it.effect(
    'keeps what an ask needs when the store’s answer is lost, and removes it when the store refuses',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { world, owner, laptop } = yield* paired;
        yield* Effect.promise(() => owner.createEnvironment('acme/app'));
        const creating = (answer: (made: Response) => Response): TestWorld => ({
          ...world,
          fetch: async (input, init) => {
            const request = new Request(input, init);
            const isCreate =
              request.method === 'POST' && new URL(request.url).pathname === '/api/v1/asks';
            return isCreate ? answer(await world.fetch(request)) : world.fetch(request);
          },
        });

        // The store made the ask, and its answer never arrived.
        const lost = yield* ask(
          creating(() => {
            throw new TypeError('fetch failed');
          }),
          laptop,
          reading('acme/app'),
        );
        expect(lost.exitCode).toBe(7);
        expect(lost.error.message).toContain('may have been made');
        const id = /Ask ([0-9a-f-]{36})/.exec(lost.error.message)?.[1] ?? '';
        expect(lost.error.message).toContain(`baymutt ask wait ${id}`);
        yield* Effect.promise(() => owner.approveStep(id, 0));
        expect((yield* wait(world, laptop, id)).lines[0]).toMatchObject({ status: 'approved' });

        // The store said no in its own words: there is no ask, so nothing is kept for one.
        const before = yield* fs.readDirectory(keysOf(laptop));
        const refused = yield* ask(
          creating(
            () =>
              new Response(
                JSON.stringify({
                  code: 'LimitReachedError',
                  message: 'Up to 20 asks wait for the owner in one org at once.',
                  limit: 20,
                }),
                { status: 403, headers: { 'content-type': 'application/json' } },
              ),
          ),
          laptop,
          reading('acme/app'),
        );
        expect(refused.exitCode).toBe(6);
        expect(yield* fs.readDirectory(keysOf(laptop))).toEqual(before);

        // Lost on its way, and never made: a wait says so and removes what was kept.
        const never = yield* ask(
          {
            ...world,
            fetch: (input, init) => {
              const request = new Request(input, init);
              return request.method === 'POST' && new URL(request.url).pathname === '/api/v1/asks'
                ? Promise.reject(new TypeError('fetch failed'))
                : world.fetch(request);
            },
          },
          laptop,
          reading('acme/app'),
        );
        const neverId = /Ask ([0-9a-f-]{36})/.exec(never.error.message)?.[1] ?? '';
        const gone = yield* wait(world, laptop, neverId);
        expect(gone.exitCode).toBe(5);
        expect(gone.error.message).toContain('never reached the store');
        expect(yield* fs.readDirectory(keysOf(laptop))).toEqual(before);
      }),
  );

  it.effect('removes key files the store no longer lists, and keeps a waiting one', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { world, owner, laptop } = yield* paired;
      yield* Effect.promise(() => owner.createEnvironment('acme/app'));
      const keyOf = Effect.fnUntraced(function* (id: string) {
        return (yield* Effect.promise(() => owner.ask(id))).steps[0]?.key?.id ?? '';
      });
      const waiting = yield* keyOf(yield* asked(world, laptop, reading('acme/app')));
      const revoked = yield* askApproved(world, owner, laptop, 'acme/app');
      yield* run(world, laptop, ['key', 'revoke', revoked.id]);
      yield* TestClock.setTime(TEST_NOW);
      const stray = crypto.randomUUID();
      yield* fs.writeFileString(`${keysOf(laptop)}/${stray}`, 'baymutt_key_stray\n');
      const pinnedSeconds = TEST_NOW / 1000;
      yield* Effect.promise(() =>
        Promise.all(
          [waiting, revoked.id, stray].map(id =>
            utimes(`${keysOf(laptop)}/${id}`, pinnedSeconds, pinnedSeconds),
          ),
        ),
      );
      // A file this young may be an ask in another terminal that has not sent its ask yet.
      yield* asked(world, laptop, reading('acme/app'));
      expect(yield* fs.exists(`${keysOf(laptop)}/${stray}`)).toBe(true);

      yield* TestClock.adjust('1 hour');
      yield* asked(world, laptop, reading('acme/app'));

      expect(yield* fs.exists(`${keysOf(laptop)}/${waiting}`)).toBe(true);
      expect(yield* fs.exists(`${keysOf(laptop)}/${revoked.id}`)).toBe(false);
      expect(yield* fs.exists(`${keysOf(laptop)}/${stray}`)).toBe(false);
    }),
  );
});

describe('a change step', () => {
  it.effect('that only gives back takes effect at once, and wait checks the key', () =>
    Effect.gen(function* () {
      const { world, owner, laptop } = yield* paired;
      yield* Effect.promise(async () => {
        await owner.createEnvironment('acme/app/production');
        await owner.createEnvironment('acme/app/staging');
      });
      const held = yield* askApproved(
        world,
        owner,
        laptop,
        'acme/app/production',
        'acme/app/staging',
      );
      const sent = yield* ask(world, laptop, {
        steps: [{ type: 'change', key: held.id, giveBack: ['acme/app/staging'] }],
      });
      expect(sent.json).toMatchObject({
        status: 'answered',
        steps: [{ index: 0, type: 'change', status: 'applied' }],
        next: expect.stringContaining('Nothing waits for the owner'),
      });
      expect(yield* isRefused(load(world, held.agent, 'acme/app/staging'))).toBe(true);
      const checked = yield* wait(world, laptop, sent.json.id);
      expect(checked).toMatchObject({
        exitCode: 0,
        lines: [{ status: 'applied', key: held.id, environments: ['acme/app/production'] }],
      });
    }),
  );

  it.effect(
    'to a service account says what it could not check, and stays in the key’s own org',
    () =>
      Effect.gen(function* () {
        const { world, owner, laptop } = yield* paired;
        yield* Effect.promise(async () => {
          await owner.createEnvironment('acme/app/production');
          await owner.createEnvironment('acme/app/staging');
          await owner.createOrg('globex');
          await owner.createEnvironment('globex/app');
        });
        const piped = yield* asked(world, laptop, {
          steps: [{ type: 'access', read: ['acme/app/production'], command: ['true'] }],
        });
        yield* Effect.promise(() => owner.approveStep(piped, 0));
        const handed = yield* wait(world, laptop, piped);
        const serviceAccount: string = handed.lines[0].key;

        const id = yield* asked(world, laptop, {
          steps: [{ type: 'change', key: serviceAccount, read: ['acme/app/staging'] }],
        });
        yield* Effect.promise(() => owner.approveStep(id, 0));
        const changed = yield* wait(world, laptop, id);
        expect(changed.exitCode).toBe(0);
        expect(changed.lines[0]).toMatchObject({
          status: 'approved',
          key: serviceAccount,
          environments: expect.arrayContaining(['acme/app/production', 'acme/app/staging']),
          unchecked: expect.stringContaining('No file of this key is on this computer'),
        });

        // A key holds environments of its own org only.
        const outside = yield* ask(world, laptop, {
          steps: [{ type: 'change', key: serviceAccount, read: ['globex/app'] }],
        });
        expect(outside.exitCode).toBe(2);
        expect(outside.error.message).toContain('steps[0]');
        expect(outside.error.message).toContain('acme');
      }),
  );
  it.effect('that asks only for a new end is in the org of its key', () =>
    Effect.gen(function* () {
      const { world, owner, laptop } = yield* paired;
      yield* Effect.promise(async () => {
        await owner.createEnvironment('acme/app');
        await owner.createOrg('globex');
        await owner.createEnvironment('globex/app');
      });
      const held = yield* askApproved(world, owner, laptop, 'acme/app');
      const before = (yield* Effect.promise(() => owner.ask(held.ask))).steps[0]?.key?.expiresAt;

      const id = yield* asked(world, laptop, {
        steps: [{ type: 'change', key: held.id, expires: '1d' }],
      });
      expect((yield* Effect.promise(() => owner.ask(id))).org.slug).toBe('acme');
      const end = world.now() + 24 * 3600 * 1000;
      yield* Effect.promise(() => owner.approveStep(id, 0, { expiresAt: end }));
      const changed = yield* wait(world, laptop, id);
      expect(changed).toMatchObject({
        exitCode: 0,
        lines: [
          {
            index: 0,
            type: 'change',
            status: 'approved',
            key: held.id,
            keyFile: held.agent.env?.BAYMUTT_KEY_FILE,
            expiresAt: end,
            environments: ['acme/app'],
          },
        ],
      });
      expect(end).not.toBe(before);

      // A key this login did not ask for, keys of two orgs, and a change that asks for nothing.
      const unknown = yield* ask(world, laptop, {
        steps: [{ type: 'change', key: crypto.randomUUID(), expires: '1d' }],
      });
      expect(unknown.exitCode).toBe(5);
      expect(unknown.error.message).toContain(
        'steps[0].key: no key this CLI login asked for has the id',
      );
      const globex = yield* askApproved(world, owner, laptop, 'globex/app');
      const across = yield* ask(world, laptop, {
        steps: [
          { type: 'change', key: held.id, expires: '1d' },
          { type: 'change', key: globex.id, expires: '1d' },
        ],
      });
      expect(across.exitCode).toBe(2);
      expect(across.error.message).toContain(
        'steps[1].key: an ask is for one org, and this one changes keys of acme and globex',
      );
      const nothing = yield* ask(world, laptop, { steps: [{ type: 'change', key: held.id }] });
      expect(nothing.exitCode).toBe(2);
      expect(nothing.error.message).toContain('steps[0]: a `change` step asks for something');
      expect(
        world.sqlite
          .prepare('SELECT COUNT(*) AS n FROM ask WHERE id NOT IN (?, ?, ?)')
          .get(id, held.ask, globex.ask),
      ).toEqual({ n: 0 });
    }),
  );
});

describe('per-item skipping', () => {
  it.effect(
    'reports skipped items with opened reasons on approved secrets and environments steps',
    () =>
      Effect.gen(function* () {
        const { world, owner, laptop } = yield* paired;
        yield* Effect.promise(() => owner.createEnvironment('acme/app/staging'));

        const id = yield* asked(world, laptop, {
          steps: [
            {
              type: 'environments',
              items: [
                { op: 'create', environment: 'acme/app/preview' },
                { op: 'delete', environment: 'acme/app/staging' },
              ],
            },
            {
              type: 'secrets',
              items: [
                { op: 'generate', environment: 'acme/app/preview', name: 'KEPT_TOKEN' },
                { op: 'paste', environment: 'acme/app/preview', name: 'SKIPPED_KEY' },
              ],
            },
          ],
        });
        yield* Effect.promise(async () => {
          await owner.approveStep(id, 0, {
            skipped: [{ item: 1, reason: 'Staging is still in use.' }],
          });
          await owner.approveStep(id, 1, {
            skipped: [{ item: 1, reason: 'Rotating this key tomorrow.' }],
          });
        });

        const waited = yield* wait(world, laptop, id);
        expect(waited.exitCode).toBe(0);
        expect(waited.lines).toEqual([
          {
            ask: id,
            index: 0,
            type: 'environments',
            status: 'approved',
            skipped: [
              {
                item: 1,
                op: 'delete',
                environment: 'acme/app/staging',
                reason: 'Staging is still in use.',
              },
            ],
          },
          {
            ask: id,
            index: 1,
            type: 'secrets',
            status: 'approved',
            skipped: [
              {
                item: 1,
                op: 'paste',
                environment: 'acme/app/preview',
                name: 'SKIPPED_KEY',
                reason: 'Rotating this key tomorrow.',
              },
            ],
          },
        ]);
        const secrets = (yield* run(world, laptop, ['secret', 'list', 'acme/app/preview'])).json
          .secrets;
        expect(secrets.map(({ name }: { name: string }) => name)).toEqual(['KEPT_TOKEN']);
      }),
  );

  it.effect(
    'verifies partial access grants and refuses an approved access step with every item skipped',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { world, owner, laptop } = yield* paired;
        yield* Effect.promise(async () => {
          await owner.createEnvironment('acme/app/staging');
          await owner.createEnvironment('acme/app/production');
          await owner.set('acme/app/staging', 'API_KEY', 'staging-secret');
          await owner.set('acme/app/production', 'API_KEY', 'prod-secret');
        });

        const partialId = yield* asked(world, laptop, {
          steps: [{ type: 'access', read: ['acme/app/staging', 'acme/app/production'] }],
        });
        yield* Effect.promise(() =>
          owner.approveStep(partialId, 0, {
            skipped: [{ item: 1, reason: 'No production read for this task.' }],
          }),
        );

        const waited = yield* wait(world, laptop, partialId);
        expect(waited.exitCode).toBe(0);
        expect(waited.lines[0]).toMatchObject({
          ask: partialId,
          index: 0,
          type: 'access',
          status: 'approved',
          environments: ['acme/app/staging'],
          skipped: [
            {
              item: 1,
              environment: 'acme/app/production',
              reason: 'No production read for this task.',
            },
          ],
        });
        const agent = withKeyFile(laptop, waited.lines[0].keyFile);
        expect(yield* load(world, agent, 'acme/app/staging')).toEqual({
          API_KEY: 'staging-secret',
        });
        expect(yield* isRefused(load(world, agent, 'acme/app/production'))).toBe(true);

        // A store forging all-skipped on an approved access step is refused with integrity error.
        const forgedId = yield* asked(world, laptop, {
          steps: [{ type: 'access', read: ['acme/app/staging'] }],
        });
        const forgedKeyId = (yield* Effect.promise(() => owner.ask(forgedId))).steps[0]?.key?.id;
        world.sqlite
          .prepare("UPDATE ask_step SET status = 'approved', resolved_at = 1 WHERE ask_id = ?")
          .run(forgedId);
        world.sqlite
          .prepare("UPDATE ask_item SET status = 'skipped' WHERE ask_id = ?")
          .run(forgedId);

        const refused = yield* wait(world, laptop, forgedId);
        expect(refused.exitCode).toBe(8);
        expect(refused.lines[0].error.message).toContain(
          'kept environments do not match what was asked here',
        );
        expect(yield* fs.exists(`${keysOf(laptop)}/${forgedKeyId ?? ''}`)).toBe(true);
      }),
  );

  it.effect('verifies kept reads and give-backs on a partially skipped change step', () =>
    Effect.gen(function* () {
      const { world, owner, laptop } = yield* paired;
      yield* Effect.promise(async () => {
        await owner.createEnvironment('acme/app/staging');
        await owner.createEnvironment('acme/app/preview');
        await owner.createEnvironment('acme/app/production');
        await owner.createEnvironment('acme/app/legacy');
        await owner.set('acme/app/preview', 'TOKEN', 'preview-token');
      });
      const held = yield* askApproved(world, owner, laptop, 'acme/app/staging', 'acme/app/legacy');

      const id = yield* asked(world, laptop, {
        steps: [
          {
            type: 'change',
            key: held.id,
            read: ['acme/app/preview', 'acme/app/production'],
            giveBack: ['acme/app/staging', 'acme/app/legacy'],
          },
        ],
      });
      // Positions: 0 read preview, 1 read production, 2 give-back staging, 3 give-back legacy.
      yield* Effect.promise(() =>
        owner.approveStep(id, 0, {
          skipped: [
            { item: 1, reason: 'Keep production off this key.' },
            { item: 2, reason: 'You still need staging.' },
          ],
        }),
      );

      const waited = yield* wait(world, laptop, id);
      expect(waited.exitCode).toBe(0);
      expect(waited.lines[0]).toMatchObject({
        ask: id,
        index: 0,
        type: 'change',
        status: 'approved',
        key: held.id,
        environments: expect.arrayContaining(['acme/app/staging', 'acme/app/preview']),
        skipped: [
          {
            item: 1,
            op: 'read',
            environment: 'acme/app/production',
            reason: 'Keep production off this key.',
          },
          {
            item: 2,
            op: 'give-back',
            environment: 'acme/app/staging',
            reason: 'You still need staging.',
          },
        ],
      });
      expect(waited.lines[0].environments).toHaveLength(2);
      expect(waited.lines[0]).not.toHaveProperty('unchecked');
      expect(yield* load(world, held.agent, 'acme/app/preview')).toEqual({
        TOKEN: 'preview-token',
      });
      expect(yield* isRefused(load(world, held.agent, 'acme/app/legacy'))).toBe(true);

      // A skipped give-back with no verified owner reason reports `unchecked`, and a store marking
      // a still-readable environment as skipped on access or change fails with integrity (exit 8).
      const unreasonedId = yield* asked(world, laptop, {
        steps: [
          {
            type: 'change',
            key: held.id,
            read: ['acme/app/production'],
            giveBack: ['acme/app/staging'],
          },
        ],
      });
      yield* Effect.promise(() =>
        owner.approveStep(unreasonedId, 0, {
          skipped: [{ item: 1 }],
        }),
      );
      const unreasoned = yield* wait(world, laptop, unreasonedId);
      expect(unreasoned.exitCode).toBe(0);
      expect(unreasoned.lines[0]).toMatchObject({
        status: 'approved',
        environments: expect.arrayContaining([
          'acme/app/staging',
          'acme/app/preview',
          'acme/app/production',
        ]),
        unchecked: expect.stringContaining('no verified owner reason'),
      });

      const lyingAccessId = yield* asked(world, laptop, {
        steps: [{ type: 'access', read: ['acme/app/staging', 'acme/app/production'] }],
      });
      yield* Effect.promise(() => owner.approveStep(lyingAccessId, 0));
      world.sqlite
        .prepare(
          "UPDATE ask_item SET status = 'skipped' WHERE ask_id = ? AND step_position = 0 AND position = 1",
        )
        .run(lyingAccessId);
      const lyingAccess = yield* wait(world, laptop, lyingAccessId);
      expect(lyingAccess.exitCode).toBe(8);
      expect(lyingAccess.lines[0].error.message).toContain(
        'skipped an environment that it can read',
      );
    }),
  );

  it.effect('refuses a store that swaps two secrets’ names in an ask answer', () =>
    Effect.gen(function* () {
      const { world, owner, laptop } = yield* paired;
      yield* Effect.promise(() => owner.createEnvironment('acme/app'));
      const id = yield* asked(world, laptop, {
        steps: [
          {
            type: 'secrets',
            items: [
              { op: 'generate', environment: 'acme/app', name: 'FIRST_SECRET' },
              { op: 'generate', environment: 'acme/app', name: 'SECOND_SECRET' },
            ],
          },
        ],
      });
      yield* Effect.promise(() => owner.approveStep(id, 0, { skipped: [{ item: 0 }] }));

      const swappedWorld: TestWorld = {
        ...world,
        fetch: async (input, init) => {
          const response = await world.fetch(new Request(input, init));
          const text = await response.text();
          const body = JSON.parse(text);
          if (Array.isArray(body?.steps) && Array.isArray(body.steps[0]?.items)) {
            const [first, second] = body.steps[0].items;
            body.steps[0].items = [
              { ...first, name: second.name, sealedName: second.sealedName },
              { ...second, name: first.name, sealedName: first.sealedName },
            ];
          }
          return new Response(JSON.stringify(body), {
            status: response.status,
            headers: { 'content-type': 'application/json' },
          });
        },
      };
      expect((yield* wait(swappedWorld, laptop, id)).exitCode).toBe(8);
    }),
  );

  it.effect('never shows a forged item skip reason and reports reasonError instead', () =>
    Effect.gen(function* () {
      const { world, owner, laptop } = yield* paired;
      yield* Effect.promise(() => owner.createEnvironment('acme/app'));
      const id = yield* asked(world, laptop, {
        steps: [
          {
            type: 'secrets',
            items: [
              { op: 'generate', environment: 'acme/app', name: 'KEPT' },
              { op: 'generate', environment: 'acme/app', name: 'SKIPPED_WRONG_INDEX' },
              { op: 'generate', environment: 'acme/app', name: 'SKIPPED_WRONG_KEY' },
            ],
          },
          {
            type: 'secrets',
            items: [{ op: 'generate', environment: 'acme/app', name: 'REJECTED_ITEM' }],
          },
        ],
      });
      yield* Effect.promise(async () => {
        await owner.approveStep(id, 0, {
          skipped: [
            { item: 1, reason: 'Real reason on item 1.' },
            { item: 2, reason: 'Real reason on item 2.' },
          ],
        });
        await owner.rejectStep(id, 1, {
          skipped: [{ item: 0, reason: 'Rejected item reason.' }],
        });
      });

      // Forgery 1: swap item 1's valid note onto item 2 (wrong item index).
      // Forgery 2: seal a note with an untrusted key onto item 1.
      const askRow = yield* Effect.promise(() => owner.ask(id));
      const appEnvId = askRow.steps[0]?.items?.[1]?.environmentId ?? '';
      const stranger = yield* Effect.promise(async () => {
        const pair = await generateEnvironmentKey();
        return importPrivateKey(pair.privateKey, 'a stranger');
      });
      const wrongKeyNote = yield* Effect.promise(() =>
        sealItemNote({
          accountKey: stranger,
          loginPublicKey: askRow.maker.publicKey,
          item: {
            askId: id,
            stepIndex: 0,
            itemIndex: 1,
            decision: 'approved',
            environmentId: appEnvId,
            name: 'SKIPPED_WRONG_INDEX',
          },
          note: 'Forged by stranger.',
        }),
      );
      // Forgery 3: copy the rejected step's item note onto an approved step (wrong decision).
      world.sqlite
        .prepare(
          `UPDATE ask_item
           SET note = (SELECT note FROM ask_item WHERE ask_id = ? AND step_position = 0 AND position = 1)
           WHERE ask_id = ? AND step_position = 0 AND position = 2`,
        )
        .run(id, id);
      world.sqlite
        .prepare(
          'UPDATE ask_item SET note = ? WHERE ask_id = ? AND step_position = 0 AND position = 1',
        )
        .run(wrongKeyNote, id);
      world.sqlite
        .prepare("UPDATE ask_step SET status = 'approved' WHERE ask_id = ? AND position = 1")
        .run(id);

      const waited = yield* wait(world, laptop, id);
      expect(waited.exitCode).toBe(0);
      expect(waited.stdout).not.toContain('Forged by stranger.');
      expect(waited.stdout).not.toContain('Real reason on item 1.');
      expect(waited.stdout).not.toContain('Rejected item reason.');
      expect(waited.lines[0].skipped).toEqual([
        {
          item: 1,
          op: 'generate',
          environment: 'acme/app',
          name: 'SKIPPED_WRONG_INDEX',
          reasonError: expect.stringContaining('could not be verified'),
        },
        {
          item: 2,
          op: 'generate',
          environment: 'acme/app',
          name: 'SKIPPED_WRONG_KEY',
          reasonError: expect.stringContaining('could not be verified'),
        },
      ]);
      expect(waited.lines[1].skipped).toEqual([
        {
          item: 0,
          op: 'generate',
          environment: 'acme/app',
          name: 'REJECTED_ITEM',
          reasonError: expect.stringContaining('could not be verified'),
        },
      ]);
    }),
  );

  it.effect('reports per-item skip reasons on a rejected step and exits 4', () =>
    Effect.gen(function* () {
      const { world, owner, laptop } = yield* paired;
      yield* Effect.promise(() => owner.createEnvironment('acme/app'));
      const id = yield* asked(world, laptop, {
        steps: [
          {
            type: 'secrets',
            items: [
              { op: 'generate', environment: 'acme/app', name: 'FIRST' },
              { op: 'generate', environment: 'acme/app', name: 'SECOND' },
            ],
          },
        ],
      });
      yield* Effect.promise(() =>
        owner.rejectStep(id, 0, {
          note: 'Try again after cleanup.',
          skipped: [{ item: 1, reason: 'SECOND is deprecated.' }],
        }),
      );

      const rejected = yield* wait(world, laptop, id);
      expect(rejected.exitCode).toBe(4);
      expect(rejected.lines).toEqual([
        {
          ask: id,
          index: 0,
          type: 'secrets',
          status: 'rejected',
          note: 'Try again after cleanup.',
          skipped: [
            {
              item: 1,
              op: 'generate',
              environment: 'acme/app',
              name: 'SECOND',
              reason: 'SECOND is deprecated.',
            },
          ],
        },
      ]);
    }),
  );

  it.effect(
    'decodes a legacy .ask file without items and refuses mismatched store items when kept',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { world, owner, laptop } = yield* paired;
        yield* Effect.promise(async () => {
          await owner.createEnvironment('acme/app/staging');
          await owner.createEnvironment('acme/app/production');
        });
        const id = yield* asked(world, laptop, {
          steps: [{ type: 'access', read: ['acme/app/staging', 'acme/app/production'] }],
        });
        const recordPath = `${keysOf(laptop)}/${id}.ask`;
        const keptWithItems = JSON.parse(yield* fs.readFileString(recordPath));

        // With items kept: a store answering with a fabricated item list is refused (exit 8).
        const forgedItemsWorld: TestWorld = {
          ...world,
          fetch: async (input, init) => {
            const response = await world.fetch(new Request(input, init));
            const text = await response.text();
            const body = JSON.parse(text);
            if (Array.isArray(body?.steps) && Array.isArray(body.steps[0]?.read)) {
              body.steps[0].read = [
                { ...body.steps[0].read[0], environmentId: crypto.randomUUID() },
                body.steps[0].read[1],
              ];
            }
            return new Response(JSON.stringify(body), {
              status: response.status,
              headers: { 'content-type': 'application/json' },
            });
          },
        };
        expect((yield* wait(forgedItemsWorld, laptop, id)).exitCode).toBe(8);

        // Legacy `.ask` file written before `items` existed: decodes and finishes cleanly.
        const legacy = {
          id: keptWithItems.id,
          steps: keptWithItems.steps.map(
            ({ asked: { items: _omitted, ...askedStep } }: { asked: Record<string, unknown> }) => ({
              asked: askedStep,
            }),
          ),
        };
        yield* fs.writeFileString(recordPath, `${JSON.stringify(legacy)}\n`, { mode: 0o600 });
        const decoded = yield* withSeat(
          world,
          laptop,
          readAsk(id).pipe(Effect.provide(Settings.layer)),
        );
        expect(decoded._tag).toBe('Some');

        yield* Effect.promise(() =>
          owner.approveStep(id, 0, {
            skipped: [{ item: 1, reason: 'Legacy ask skip reason.' }],
          }),
        );
        const waited = yield* wait(world, laptop, id);
        expect(waited.exitCode).toBe(0);
        expect(waited.lines[0]).toMatchObject({
          status: 'approved',
          environments: ['acme/app/staging'],
          skipped: [
            {
              item: 1,
              environment: 'acme/app/production',
              reason: 'Legacy ask skip reason.',
            },
          ],
        });
      }),
  );
});

describe('copy and move secrets', () => {
  it.effect(
    'copies secrets (same name and renamed) in the owner’s browser without granting the login read access',
    () =>
      Effect.gen(function* () {
        const { world, owner, laptop } = yield* paired;
        yield* Effect.promise(async () => {
          await owner.createEnvironment('acme/app/staging');
          await owner.createEnvironment('acme/app/production');
          await owner.set('acme/app/staging', 'SMTP_PASSWORD', 'smtp-secret-value');
          await owner.set('acme/app/staging', 'LEGACY_KEY', 'legacy-secret-value');
        });

        const id = yield* asked(world, laptop, {
          reason: 'copy staging secrets to production',
          steps: [
            {
              type: 'secrets',
              items: [
                {
                  op: 'copy',
                  environment: 'acme/app/production',
                  name: 'SMTP_PASSWORD',
                  from: { environment: 'acme/app/staging' },
                },
                {
                  op: 'copy',
                  environment: 'acme/app/production',
                  name: 'API_KEY',
                  from: { environment: 'acme/app/staging', name: 'LEGACY_KEY' },
                },
              ],
            },
          ],
        });
        yield* Effect.promise(() => owner.approveStep(id, 0));
        const waited = yield* wait(world, laptop, id);
        expect(waited.exitCode).toBe(0);
        expect(waited.lines).toEqual([{ ask: id, index: 0, type: 'secrets', status: 'approved' }]);
        expect(waited.stdout + waited.stderr).not.toContain('smtp-secret-value');
        expect(waited.stdout + waited.stderr).not.toContain('legacy-secret-value');

        // CLI login still holds no read access to either environment.
        expect(yield* isRefused(load(world, laptop, 'acme/app/staging'))).toBe(true);
        expect(yield* isRefused(load(world, laptop, 'acme/app/production'))).toBe(true);

        // A reader key loads copied values from production and intact originals from staging.
        const { agent } = yield* askApproved(
          world,
          owner,
          laptop,
          'acme/app/staging',
          'acme/app/production',
        );
        expect(yield* load(world, agent, 'acme/app/production')).toEqual({
          SMTP_PASSWORD: 'smtp-secret-value',
          API_KEY: 'legacy-secret-value',
        });
        expect(yield* load(world, agent, 'acme/app/staging')).toEqual({
          SMTP_PASSWORD: 'smtp-secret-value',
          LEGACY_KEY: 'legacy-secret-value',
        });
      }),
  );

  it.effect(
    'moves secrets (cross-env with rename and same-env rename) and sends sources to the bin restorable later',
    () =>
      Effect.gen(function* () {
        const { world, owner, laptop } = yield* paired;
        yield* Effect.promise(async () => {
          await owner.createEnvironment('acme/app/staging');
          await owner.createEnvironment('acme/app/production');
          await owner.set('acme/app/staging', 'OLD_WEBHOOK', 'webhook-value');
          await owner.set('acme/app/production', 'OLD_NAME', 'renamed-value');
        });

        const id = yield* asked(world, laptop, {
          reason: 'move and rename secrets',
          steps: [
            {
              type: 'secrets',
              items: [
                {
                  op: 'move',
                  environment: 'acme/app/production',
                  name: 'WEBHOOK_SECRET',
                  from: { environment: 'acme/app/staging', name: 'OLD_WEBHOOK' },
                },
                {
                  op: 'move',
                  environment: 'acme/app/production',
                  name: 'NEW_NAME',
                  from: { environment: 'acme/app/production', name: 'OLD_NAME' },
                },
              ],
            },
          ],
        });
        yield* Effect.promise(() => owner.approveStep(id, 0));
        expect((yield* wait(world, laptop, id)).exitCode).toBe(0);

        const { agent } = yield* askApproved(
          world,
          owner,
          laptop,
          'acme/app/staging',
          'acme/app/production',
        );
        expect(yield* load(world, agent, 'acme/app/production')).toEqual({
          WEBHOOK_SECRET: 'webhook-value',
          NEW_NAME: 'renamed-value',
        });
        expect(yield* load(world, agent, 'acme/app/staging')).toEqual({});

        // Both moved sources are in the bin for 30 days.
        const bin = yield* run(world, laptop, ['bin', 'list']);
        expect(bin.json.secrets).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              environmentName: 'app/staging',
              name: 'OLD_WEBHOOK',
              latestVersion: 1,
            }),
            expect.objectContaining({
              environmentName: 'app/production',
              name: 'OLD_NAME',
              latestVersion: 1,
            }),
          ]),
        );

        // Restoring a moved source from the bin brings its value back.
        const restoreId = yield* asked(world, laptop, {
          reason: 'restore moved secret from bin',
          steps: [
            {
              type: 'secrets',
              items: [{ op: 'restore', environment: 'acme/app/staging', name: 'OLD_WEBHOOK' }],
            },
          ],
        });
        yield* Effect.promise(() => owner.approveStep(restoreId, 0));
        expect((yield* wait(world, laptop, restoreId)).exitCode).toBe(0);
        expect(yield* load(world, agent, 'acme/app/staging')).toEqual({
          OLD_WEBHOOK: 'webhook-value',
        });
      }),
  );

  it.effect('enforces strict overwrite semantics for copy and move', () =>
    Effect.gen(function* () {
      const { world, owner, laptop } = yield* paired;
      yield* Effect.promise(async () => {
        await owner.createEnvironment('acme/app/src');
        await owner.createEnvironment('acme/app/dst');
        await owner.set('acme/app/src', 'TOKEN', 'new-token');
        await owner.set('acme/app/dst', 'TOKEN', 'old-token');
        await owner.set('acme/app/dst', 'BINNED', 'binned-token');
        await owner.deleteSecret('acme/app/dst', 'BINNED');
      });

      // overwrite omitted is refused when dest exists live (conflict, exit 6).
      const refusedLive = yield* ask(world, laptop, {
        steps: [
          {
            type: 'secrets',
            items: [
              {
                op: 'copy',
                environment: 'acme/app/dst',
                name: 'TOKEN',
                from: { environment: 'acme/app/src' },
              },
            ],
          },
        ],
      });
      expect(refusedLive.exitCode).toBe(6);

      // overwrite: true succeeds when dest exists live.
      const overwriteId = yield* asked(world, laptop, {
        steps: [
          {
            type: 'secrets',
            items: [
              {
                op: 'copy',
                environment: 'acme/app/dst',
                name: 'TOKEN',
                from: { environment: 'acme/app/src' },
                overwrite: true,
              },
            ],
          },
        ],
      });
      yield* Effect.promise(() => owner.approveStep(overwriteId, 0));
      expect((yield* wait(world, laptop, overwriteId)).exitCode).toBe(0);

      // overwrite: true is refused when dest does not exist (exit 5).
      const refusedMissing = yield* ask(world, laptop, {
        steps: [
          {
            type: 'secrets',
            items: [
              {
                op: 'copy',
                environment: 'acme/app/dst',
                name: 'FRESH',
                from: { environment: 'acme/app/src', name: 'TOKEN' },
                overwrite: true,
              },
            ],
          },
        ],
      });
      expect(refusedMissing.exitCode).toBe(5);

      // overwrite: true is refused when dest is in the bin (exit 5).
      const refusedBinned = yield* ask(world, laptop, {
        steps: [
          {
            type: 'secrets',
            items: [
              {
                op: 'copy',
                environment: 'acme/app/dst',
                name: 'BINNED',
                from: { environment: 'acme/app/src', name: 'TOKEN' },
                overwrite: true,
              },
            ],
          },
        ],
      });
      expect(refusedBinned.exitCode).toBe(5);

      // overwrite: true is refused when dest is a newly created env in an earlier step (exit 5).
      const refusedNewEnv = yield* ask(world, laptop, {
        steps: [
          { type: 'environments', items: [{ op: 'create', environment: 'acme/app/new-dst' }] },
          {
            type: 'secrets',
            items: [
              {
                op: 'copy',
                environment: 'acme/app/new-dst',
                name: 'TOKEN',
                from: { environment: 'acme/app/src' },
                overwrite: true,
              },
            ],
          },
        ],
      });
      expect(refusedNewEnv.exitCode).toBe(5);

      // overwrite omitted succeeds when dest is in the bin.
      const overBinnedId = yield* asked(world, laptop, {
        steps: [
          {
            type: 'secrets',
            items: [
              {
                op: 'copy',
                environment: 'acme/app/dst',
                name: 'BINNED',
                from: { environment: 'acme/app/src', name: 'TOKEN' },
              },
            ],
          },
        ],
      });
      yield* Effect.promise(() => owner.approveStep(overBinnedId, 0));
      expect((yield* wait(world, laptop, overBinnedId)).exitCode).toBe(0);

      const { agent } = yield* askApproved(world, owner, laptop, 'acme/app/dst');
      expect(yield* load(world, agent, 'acme/app/dst')).toEqual({
        TOKEN: 'new-token',
        BINNED: 'new-token',
      });
    }),
  );

  it.effect(
    'prints from, overwrite, and verified owner skip reason for skipped copy/move items',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { world, owner, laptop } = yield* paired;
        yield* Effect.promise(async () => {
          await owner.createEnvironment('acme/app/staging');
          await owner.createEnvironment('acme/app/production');
          await owner.set('acme/app/staging', 'KEEP_ME', 'keep-val');
          await owner.set('acme/app/staging', 'SKIP_COPY', 'skip-copy-val');
          await owner.set('acme/app/staging', 'SKIP_MOVE', 'skip-move-val');
          await owner.set('acme/app/production', 'SKIP_MOVE_DEST', 'existing-val');
        });

        const id = yield* asked(world, laptop, {
          steps: [
            {
              type: 'secrets',
              items: [
                {
                  op: 'copy',
                  environment: 'acme/app/production',
                  name: 'KEEP_ME',
                  from: { environment: 'acme/app/staging' },
                },
                {
                  op: 'copy',
                  environment: 'acme/app/production',
                  name: 'SKIP_COPY',
                  from: { environment: 'acme/app/staging' },
                },
                {
                  op: 'move',
                  environment: 'acme/app/production',
                  name: 'SKIP_MOVE_DEST',
                  from: { environment: 'acme/app/staging', name: 'SKIP_MOVE' },
                  overwrite: true,
                },
              ],
            },
          ],
        });
        yield* Effect.promise(() =>
          owner.approveStep(id, 0, {
            skipped: [
              { item: 1, reason: 'Staging only.' },
              { item: 2, reason: 'Keep existing production value.' },
            ],
          }),
        );

        const waited = yield* wait(world, laptop, id);
        expect(waited.exitCode).toBe(0);
        expect(waited.lines).toEqual([
          {
            ask: id,
            index: 0,
            type: 'secrets',
            status: 'approved',
            skipped: [
              {
                item: 1,
                op: 'copy',
                environment: 'acme/app/production',
                name: 'SKIP_COPY',
                from: { environment: 'acme/app/staging', name: 'SKIP_COPY' },
                overwrite: false,
                reason: 'Staging only.',
              },
              {
                item: 2,
                op: 'move',
                environment: 'acme/app/production',
                name: 'SKIP_MOVE_DEST',
                from: { environment: 'acme/app/staging', name: 'SKIP_MOVE' },
                overwrite: true,
                reason: 'Keep existing production value.',
              },
            ],
          },
        ]);

        // Fallback path when a local `.ask` record omits `items`: resolves source env and name via `listEnvironments` + `openStoredName`.
        const id2 = yield* asked(world, laptop, {
          steps: [
            {
              type: 'secrets',
              items: [
                {
                  op: 'copy',
                  environment: 'acme/app/production',
                  name: 'KEEP_ME_2',
                  from: { environment: 'acme/app/staging', name: 'KEEP_ME' },
                },
                {
                  op: 'move',
                  environment: 'acme/app/production',
                  name: 'SKIP_MOVE_2',
                  from: { environment: 'acme/app/staging', name: 'SKIP_MOVE' },
                },
              ],
            },
          ],
        });
        const recordPath = `${keysOf(laptop)}/${id2}.ask`;
        const kept = JSON.parse(yield* fs.readFileString(recordPath));
        const withoutItems = {
          id: kept.id,
          steps: kept.steps.map(
            ({ asked: { items: _omitted, ...askedStep } }: { asked: Record<string, unknown> }) => ({
              asked: askedStep,
            }),
          ),
        };
        yield* fs.writeFileString(recordPath, `${JSON.stringify(withoutItems)}\n`, { mode: 0o600 });
        yield* Effect.promise(() =>
          owner.approveStep(id2, 0, {
            skipped: [{ item: 1, reason: 'Fallback skip reason.' }],
          }),
        );
        const waitedFallback = yield* wait(world, laptop, id2);
        expect(waitedFallback.exitCode).toBe(0);
        expect(waitedFallback.lines[0].skipped).toEqual([
          {
            item: 1,
            op: 'move',
            environment: 'acme/app/production',
            name: 'SKIP_MOVE_2',
            from: { environment: 'acme/app/staging', name: 'SKIP_MOVE' },
            overwrite: false,
            reason: 'Fallback skip reason.',
          },
        ]);
      }),
  );

  it.effect(
    'refuses a forged store that tampers with sourceEnvironmentId, sourceName, or overwrite on GET /asks/:id',
    () =>
      Effect.gen(function* () {
        const { world, owner, laptop } = yield* paired;
        yield* Effect.promise(async () => {
          await owner.createEnvironment('acme/app/staging');
          await owner.createEnvironment('acme/app/production');
          await owner.set('acme/app/staging', 'API_KEY', 'staging-val');
        });

        const id = yield* asked(world, laptop, {
          steps: [
            {
              type: 'secrets',
              items: [
                {
                  op: 'copy',
                  environment: 'acme/app/production',
                  name: 'API_KEY',
                  from: { environment: 'acme/app/staging' },
                },
              ],
            },
          ],
        });

        const tamper = (mutate: (item: Record<string, unknown>) => void): TestWorld => ({
          ...world,
          fetch: async (input, init) => {
            const response = await world.fetch(new Request(input, init));
            const body = JSON.parse(await response.text());
            if (Array.isArray(body?.steps) && Array.isArray(body.steps[0]?.items)) {
              mutate(body.steps[0].items[0]);
            }
            return new Response(JSON.stringify(body), {
              status: response.status,
              headers: { 'content-type': 'application/json' },
            });
          },
        });

        const forgedSourceEnv = yield* wait(
          tamper(item => {
            item.sourceEnvironmentId = crypto.randomUUID();
          }),
          laptop,
          id,
        );
        expect(forgedSourceEnv.exitCode).toBe(8);
        expect(forgedSourceEnv.error).toMatchObject({ code: 'IntegrityError' });

        const forgedSourceName = yield* wait(
          tamper(item => {
            item.sourceName = 'tampered-stored-name';
          }),
          laptop,
          id,
        );
        expect(forgedSourceName.exitCode).toBe(8);
        expect(forgedSourceName.error).toMatchObject({ code: 'IntegrityError' });

        const forgedOverwrite = yield* wait(
          tamper(item => {
            item.overwrite = true;
          }),
          laptop,
          id,
        );
        expect(forgedOverwrite.exitCode).toBe(8);
        expect(forgedOverwrite.error).toMatchObject({ code: 'IntegrityError' });
      }),
  );
});

describe('names', () => {
  it.effect('are opened in every listing', () =>
    Effect.gen(function* () {
      const { world, owner, laptop, loginId } = yield* paired;
      yield* Effect.promise(async () => {
        await owner.createEnvironment('acme/app/production');
        await owner.set('acme/app/production', 'API_KEY', 'first');
        await owner.set('acme/app/production', 'API_KEY', 'second');
        await owner.set('acme/app/production', 'OLD_KEY', 'old');
        await owner.deleteSecret('acme/app/production', 'OLD_KEY');
      });
      const { id, agent } = yield* askApproved(world, owner, laptop, 'acme/app/production');
      expect(yield* load(world, agent, 'acme/app/production')).toEqual({ API_KEY: 'second' });

      expect((yield* run(world, laptop, ['bin', 'list'])).json).toMatchObject({
        environments: [],
        secrets: [{ environmentName: 'app/production', name: 'OLD_KEY', latestVersion: 1 }],
      });
      expect(
        (yield* run(world, agent, ['secret', 'history', 'acme/app/production', 'API_KEY'])).json,
      ).toMatchObject({
        environment: 'acme/app/production',
        name: 'API_KEY',
        versions: [
          { version: 2, isCurrent: true },
          { version: 1, isCurrent: false },
        ],
      });
      const activity = (yield* run(world, agent, ['activity', 'list'])).json.events as {
        action: string;
        environmentName: string | null;
      }[];
      expect(activity).toContainEqual(
        expect.objectContaining({
          action: 'environment.load',
          environmentName: 'app/production',
        }),
      );
      const { keys } = (yield* run(world, laptop, ['key', 'list'])).json;
      expect(keys).toMatchObject(
        expect.arrayContaining([
          expect.objectContaining({ id: loginId, kind: 'cli-login', org: null, grants: [] }),
          expect.objectContaining({
            id,
            kind: 'agent-key',
            org: 'acme',
            parentId: loginId,
            grants: [expect.objectContaining({ environmentName: 'app/production' })],
          }),
        ]),
      );
      expect((yield* run(world, agent, ['auth', 'whoami'])).json.key).toMatchObject({
        id,
        grants: [{ environmentName: 'app/production' }],
      });
    }),
  );

  it.effect('in another org open with that org’s names key', () =>
    Effect.gen(function* () {
      const { world, owner, laptop } = yield* paired;
      yield* Effect.promise(async () => {
        await owner.createOrg('globex');
        await owner.createEnvironment('globex/app/production');
        await owner.set('globex/app/production', 'API_KEY', 'globex value');
        await owner.createEnvironment('acme/app/production');
      });
      expect(
        (yield* run(world, laptop, ['env', 'list'])).json.environments.map(
          ({ address }: { address: string }) => address,
        ),
      ).toEqual(expect.arrayContaining(['acme/app/production', 'globex/app/production']));
      const { id: globexKey, agent } = yield* askApproved(
        world,
        owner,
        laptop,
        'globex/app/production',
      );
      expect(
        (yield* run(world, laptop, ['key', 'list'])).json.keys.find(
          ({ id }: { id: string }) => id === globexKey,
        ),
      ).toMatchObject({ org: 'globex' });
      expect(yield* load(world, agent, 'globex/app/production')).toEqual({
        API_KEY: 'globex value',
      });
      // A name with no org says what was wrong.
      const unqualified = yield* run(world, laptop, ['secret', 'list', 'app/production']);
      expect(unqualified.exitCode).toBe(5);
      expect(unqualified.error.message).toContain('<org>/<name>');
    }),
  );

  it.effect('refuse a name the store filed under another name’s index', () =>
    Effect.gen(function* () {
      const { world, owner, laptop } = yield* paired;
      yield* Effect.promise(async () => {
        await owner.createEnvironment('acme/app/production');
        await owner.set('acme/app/production', 'PUBLIC_URL', 'https://example.com');
        await owner.set('acme/app/production', 'API_KEY', 'the secret');
      });
      // The store shows one sealed name under the other's index.
      world.sqlite.exec(
        'UPDATE secret SET sealed_name = (SELECT sealed_name FROM secret ORDER BY rowid LIMIT 1)',
      );

      expect((yield* run(world, laptop, ['secret', 'list', 'acme/app/production'])).exitCode).toBe(
        8,
      );
    }),
  );

  it.effect('as written still load: in an org not sealed yet, and from a 0.7 store', () =>
    Effect.gen(function* () {
      const { world, owner, laptop } = yield* paired;
      yield* Effect.promise(async () => {
        await owner.createEnvironment('acme/app/production');
        await owner.set('acme/app/production', 'API_KEY', 'for the deploy');
      });
      const { agent } = yield* askApproved(world, owner, laptop, 'acme/app/production');
      yield* Effect.promise(() => owner.unseal('acme'));

      expect(yield* load(world, agent, 'acme/app/production')).toEqual({
        API_KEY: 'for the deploy',
      });
      expect(
        (yield* run(world, laptop, ['secret', 'list', 'acme/app/production'])).json.secrets,
      ).toMatchObject([{ name: 'API_KEY' }]);
      // An ask waits for the owner to seal the org.
      const asking = yield* ask(world, laptop, reading('acme/app/production'));
      expect(asking.exitCode).toBe(6);
      expect(asking.error.message).toContain('not sealed yet');

      // The deploy loads with the new plugin from the store it replaces: no sealed name, no names
      // key, and only the routes that store has.
      const lastRelease = hidingSealing(world, undefined);
      expect(yield* load(lastRelease.store, agent, 'acme/app/production')).toEqual({
        API_KEY: 'for the deploy',
      });
      const paths = lastRelease.urls.map(url =>
        new URL(url).pathname.replace('/api/v1', '').replace(/[0-9a-f]{8}-[0-9a-f-]{27}/, ':id'),
      );
      expect(
        new Set(paths).isSubsetOf(new Set(['/environments', '/environments/:id/bundle', '/me'])),
      ).toBe(true);
    }),
  );

  it.effect('typed here never reach a store that hides the sealing, unless it listed them', () =>
    Effect.gen(function* () {
      const { world, owner, laptop } = yield* paired;
      const environmentId = yield* Effect.promise(async () => {
        const id = await owner.createEnvironment('acme/app/production');
        await owner.set('acme/app/production', 'SECRET_VENDOR_TOKEN', 'the secret');
        return id;
      });
      const { agent } = yield* askApproved(world, owner, laptop, 'acme/app/production');
      // The org is sealed; the store strips every sealed name and names key, so it looks unsealed.
      const { store, urls } = hidingSealing(world, null);

      const history = yield* run(store, agent, [
        'secret',
        'history',
        environmentId,
        'SECRET_VENDOR_TOKEN',
      ]);
      expect(history.exitCode).toBe(5);
      expect(history.error.message).toContain('no secret SECRET_VENDOR_TOKEN');
      const asking = yield* ask(store, laptop, {
        steps: [
          {
            type: 'secrets',
            items: [
              {
                op: 'rollback',
                environment: 'acme/app/production',
                name: 'SECRET_VENDOR_TOKEN',
                version: 1,
              },
            ],
          },
        ],
      });
      expect(asking.exitCode).toBe(6);

      expect(urls.length).toBeGreaterThan(0);
      expect(urls.filter(url => url.includes('SECRET_VENDOR_TOKEN'))).toEqual([]);
    }),
  );
});

describe('values', () => {
  it.effect('are refused when the store swaps the environment’s key or a value’s slot', () =>
    Effect.gen(function* () {
      const { world, owner, laptop } = yield* paired;
      yield* Effect.promise(async () => {
        await owner.createEnvironment('acme/app/production');
        await owner.set('acme/app/production', 'PUBLIC_URL', 'https://example.com');
        await owner.set('acme/app/production', 'API_KEY', 'the secret');
      });
      const { agent } = yield* askApproved(world, owner, laptop, 'acme/app/production');
      expect(yield* load(world, agent, 'acme/app/production')).toEqual({
        PUBLIC_URL: 'https://example.com',
        API_KEY: 'the secret',
      });

      // The store answers one name with the other's ciphertext.
      const original = world.sqlite.prepare('SELECT rowid, ciphertext FROM secret_version').all();
      world.sqlite.exec(
        'UPDATE secret_version SET ciphertext = (SELECT ciphertext FROM secret_version ORDER BY rowid LIMIT 1)',
      );
      expect(yield* isRefused(load(world, agent, 'acme/app/production'))).toBe(true);
      for (const row of original as { rowid: number; ciphertext: string }[]) {
        world.sqlite
          .prepare('UPDATE secret_version SET ciphertext = ? WHERE rowid = ?')
          .run(row.ciphertext, row.rowid);
      }

      // A store that shows a whole environment of its own: key and wrap.
      const environmentId = owner.environmentAt('acme/app/production').id;
      const forged = yield* Effect.promise(() => generateEnvironmentKey());
      world.sqlite.prepare('UPDATE environment SET public_key = ?').run(forged.publicKey);
      expect(yield* isRefused(load(world, agent, 'acme/app/production'))).toBe(true);
      const credentialRow = world.sqlite
        .prepare('SELECT id, public_key FROM credential WHERE parent_id IS NOT NULL')
        .get() as { id: string; public_key: string };
      const wrap = yield* Effect.promise(() =>
        wrapEnvironmentKey({
          environmentPrivateKey: forged.privateKey,
          readerPublicKey: credentialRow.public_key,
          readerId: credentialRow.id,
          binding: { environmentId, keyVersion: 1 },
        }),
      );
      world.sqlite.prepare('UPDATE environment_grant SET read_wrap = ?').run(wrap);
      expect(yield* isRefused(load(world, agent, 'acme/app/production'))).toBe(true);
    }),
  );
});

describe('logging in and out', () => {
  it.effect(
    'carries a description and an expiry in the link, and names a login after this computer',
    () =>
      Effect.gen(function* () {
        // `--expires` counts from the Clock, which a test starts at 0.
        yield* TestClock.setTime(TEST_NOW);
        const world = testWorld();
        const owner = yield* Effect.promise(() => makeOwner(world));
        const laptop = yield* seat;
        const pending = yield* run(world, laptop, [
          'auth',
          'login',
          '--description',
          'Agents on the work laptop',
          '--expires',
          '90d',
          '--wait',
          '0',
        ]);
        const fragment = JSON.parse(decodeURIComponent(new URL(pending.json.url).hash.slice(1)));
        expect(fragment).toMatchObject({
          name: expect.stringMatching(/^CLI on \S/),
          description: 'Agents on the work laptop',
          expiresAt: expect.any(Number),
        });
        yield* Effect.promise(() => owner.approve(pending.json.url));

        const { credentials } = yield* Effect.promise(() =>
          owner.api<{ credentials: { description: string; expiresAt: number }[] }>(
            'GET',
            '/credentials',
          ),
        );
        expect(credentials).toMatchObject([{ description: 'Agents on the work laptop' }]);
        expect(credentials[0]?.expiresAt).toBe(TEST_NOW + 90 * 24 * 3600 * 1000);
        expect(
          (yield* run(world, yield* seat, ['auth', 'login', '--expires', 'soon', '--wait', '0']))
            .exitCode,
        ).toBe(2);
      }),
  );

  it.effect('reads a link from a CLI before 0.3.0, which carries no description or expiry', () =>
    Effect.sync(() => {
      const decoded = Schema.decodeUnknownSync(Schema.fromJsonString(PairingRequestSchema))(
        JSON.stringify({
          id: crypto.randomUUID(),
          name: 'service account 1a2b3c4d',
          publicKey: 'hSDwCYkwp1R0i33ctD73Wg2_Og0mOBr066SpjqqbTmo',
          bearerHash: 'hSDwCYkwp1R0i33ctD73Wg2_Og0mOBr066SpjqqbTmo',
          pairingSecret: 'hSDwCYkwp1R0i33ctD73Wg2_Og0mOBr066SpjqqbTmo',
        }),
      );
      expect(decoded).not.toHaveProperty('description');
      expect(decoded).not.toHaveProperty('expiresAt');
    }),
  );

  it.effect('logout revokes this login and the keys its asks made, and forgets their keys', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { world, owner, laptop, loginId } = yield* paired;
      yield* Effect.promise(() => owner.createEnvironment('acme/app/production'));
      const { agent } = yield* askApproved(world, owner, laptop, 'acme/app/production');
      const ci: Seat = { configHome: laptop.configHome, env: { BAYMUTT_KEY: 'unused' } };
      const keys = `${laptop.configHome}/baymutt/localhost-5183/keys`;

      // A service account's key file, or one that is not there, logs nothing out.
      const asAgent = yield* run(world, agent, ['auth', 'logout']);
      expect(asAgent.exitCode).toBe(2);
      expect(asAgent.error.message).toContain('baymutt key revoke');
      const missing = withKeyFile(laptop, `${laptop.configHome}/no such key`);
      expect((yield* run(world, missing, ['auth', 'logout'])).exitCode).toBe(3);
      expect(yield* fs.exists(keys)).toBe(true);
      expect((yield* run(world, laptop, ['auth', 'whoami'])).exitCode).toBe(0);
      expect((yield* run(world, agent, ['auth', 'whoami'])).exitCode).toBe(0);

      const refused = yield* run(world, ci, ['auth', 'logout']);
      expect(refused.exitCode).toBe(2);
      expect(refused.error.message).toContain('BAYMUTT_KEY');

      // Another computer's CLI login, brought here in BAYMUTT_KEY_FILE, logs nothing out here.
      const desktop = yield* seat;
      const pairing = yield* run(world, desktop, [
        'auth',
        'login',
        '--name',
        'desktop',
        '--wait',
        '0',
      ]);
      yield* Effect.promise(() => owner.approve(pairing.json.url));
      yield* run(world, desktop, ['auth', 'login', '--wait', '0']);
      const visiting = yield* run(
        world,
        withKeyFile(laptop, `${desktop.configHome}/baymutt/localhost-5183/key`),
        ['auth', 'logout'],
      );
      expect(visiting.exitCode).toBe(2);
      expect(visiting.error.message).toContain('not the one this computer logged in with');
      expect(yield* fs.exists(keys)).toBe(true);
      expect((yield* run(world, laptop, ['auth', 'whoami'])).exitCode).toBe(0);
      expect((yield* run(world, desktop, ['auth', 'whoami'])).exitCode).toBe(0);
      expect((yield* run(world, desktop, ['auth', 'logout'])).exitCode).toBe(0);

      // The CLI login itself, named by BAYMUTT_KEY_FILE, as a container keeps it.
      const out = yield* run(
        world,
        withKeyFile(laptop, `${laptop.configHome}/baymutt/localhost-5183/key`),
        ['auth', 'logout'],
      );
      expect(out).toMatchObject({ exitCode: 0, json: { status: 'loggedOut' } });
      expect(out.json.revoked).toHaveLength(2);
      expect((yield* run(world, laptop, ['auth', 'whoami'])).exitCode).toBe(3);
      expect((yield* run(world, agent, ['auth', 'whoami'])).exitCode).toBe(3);
      // The keys its asks made are gone from here too.
      expect(yield* fs.exists(`${laptop.configHome}/baymutt/localhost-5183/keys`)).toBe(false);
      const { credentials } = yield* Effect.promise(() =>
        owner.api<{ credentials: unknown[] }>('GET', '/credentials'),
      );
      expect(credentials).toEqual([]);

      // Logging in again starts over, with a new key.
      const again = yield* run(world, laptop, ['auth', 'login', '--wait', '0']);
      expect(again.json).toMatchObject({ status: 'pending' });
      expect(again.json.serviceAccountId).not.toBe(loginId);
    }),
  );

  it.effect('a key from an ask stops when it expires, with its own error', () =>
    Effect.gen(function* () {
      const { world, owner, laptop } = yield* paired;
      yield* Effect.promise(() => owner.createEnvironment('acme/app/production'));
      const { agent } = yield* askApproved(world, owner, laptop, 'acme/app/production');
      expect((yield* run(world, agent, ['auth', 'whoami'])).exitCode).toBe(0);

      world.advance(3600 * 1000);

      const expired = yield* run(world, agent, ['auth', 'whoami']);
      expect(expired.exitCode).toBe(3);
      expect(expired.error.message).toContain('expired');
    }),
  );
});
