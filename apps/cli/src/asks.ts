// An ask from the terminal's side, once sent: what this computer kept of it, and where the owner
// answers it. `baymutt ask` keeps, before it sends, what each step asked for in an owner-only file
// beside the keys (`<ask id>.ask`); `ask wait` checks the store's answer against that record,
// never against what the store says the ask was, and notes there each step it has finished.
import type { Ask, AskStep } from '@baymutt/api';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import { IntegrityError, usage } from './errors.ts';
import { isId, keyFileOf } from './key-files.ts';
import { Settings } from './settings.ts';

const ids = Schema.Array(Schema.String);

const AskedEnvironmentItemSchema = Schema.Struct({
  op: Schema.Literals(['create', 'delete', 'restore']),
  environmentId: Schema.String,
  environment: Schema.String,
});

const AskedAccessItemSchema = Schema.Struct({
  environmentId: Schema.String,
  environment: Schema.String,
});

const AskedChangeItemSchema = Schema.Struct({
  op: Schema.Literals(['read', 'give-back']),
  environmentId: Schema.String,
  environment: Schema.String,
});

const AskedSecretItemSchema = Schema.Struct({
  op: Schema.Literals([
    'set',
    'paste',
    'generate',
    'delete',
    'restore',
    'rollback',
    'copy',
    'move',
  ]),
  environmentId: Schema.String,
  environment: Schema.String,
  name: Schema.String,
  /** The secret's stored blind index as sent to the store, checked against `GET /asks/:id`. */
  storedName: Schema.optionalKey(Schema.String),
  /** For `rollback`: the version number asked for. */
  version: Schema.optionalKey(Schema.Int),
  /** For `copy` and `move`: the source slot and whether overwriting a live destination is required. */
  sourceEnvironmentId: Schema.optionalKey(Schema.String),
  sourceEnvironment: Schema.optionalKey(Schema.String),
  sourceName: Schema.optionalKey(Schema.String),
  sourceStoredName: Schema.optionalKey(Schema.String),
  overwrite: Schema.optionalKey(Schema.Boolean),
});

/** What one step asked for, as typed here: what its answer is checked against. */
const AskedStepSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal('environments'),
    items: Schema.optionalKey(Schema.Array(AskedEnvironmentItemSchema)),
  }),
  Schema.Struct({
    type: Schema.Literal('access'),
    keyId: Schema.String,
    read: ids,
    items: Schema.optionalKey(Schema.Array(AskedAccessItemSchema)),
  }),
  Schema.Struct({
    type: Schema.Literal('change'),
    keyId: Schema.String,
    read: ids,
    giveBack: ids,
    asksNewEnd: Schema.Boolean,
    items: Schema.optionalKey(Schema.Array(AskedChangeItemSchema)),
  }),
  Schema.Struct({
    type: Schema.Literal('secrets'),
    items: Schema.optionalKey(Schema.Array(AskedSecretItemSchema)),
  }),
]);
export type AskedStep = typeof AskedStepSchema.Type;

const KeptAskSchema = Schema.Struct({
  id: Schema.String,
  steps: Schema.Array(
    Schema.Struct({
      asked: AskedStepSchema,
      /** What `ask wait` printed when it finished the step: printed again, never done twice. */
      ended: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  ),
});
export type KeptAsk = typeof KeptAskSchema.Type;
const KeptAskFileSchema = Schema.fromJsonString(KeptAskSchema);

/** `id` as typed, refused unless it is an id: it reaches the store's paths and this computer's files. */
export const checkedId = (id: string) =>
  isId(id)
    ? Effect.succeed(id)
    : Effect.fail(usage(`${id} is not the id of an ask: \`baymutt ask\` printed a UUID.`));

/** Where an ask's record is kept: only ever for an id, as a key file is. */
const recordFileOf = Effect.fn('asks.recordFile')(function* (id: string) {
  if (!isId(id)) return yield* usage(`${id} is not the id of an ask.`);
  return `${yield* keyFileOf(id)}.ask`;
});

/**
 * Keeps what an ask asks for, before it is sent, and again as `ask wait` finishes its steps. The
 * record is written whole beside itself and renamed over, so a kill or a full disk in the middle
 * leaves the record as it was, never half of one that no wait could decode.
 */
export const keepAsk = Effect.fn('asks.keep')(function* (ask: KeptAsk) {
  const fs = yield* FileSystem.FileSystem;
  const { keysDirectory } = yield* Settings;
  yield* fs.makeDirectory(keysDirectory, { recursive: true, mode: 0o700 }).pipe(Effect.orDie);
  const text = yield* Schema.encodeEffect(KeptAskFileSchema)(ask).pipe(Effect.orDie);
  const file = yield* recordFileOf(ask.id);
  const beside = `${file}.${crypto.randomUUID()}.tmp`;
  yield* fs.writeFileString(beside, `${text}\n`, { mode: 0o600 }).pipe(
    Effect.andThen(fs.rename(beside, file)),
    Effect.tapError(() => Effect.ignore(fs.remove(beside))),
    Effect.orDie,
  );
});

/** What ask `id` asked, as kept here; None when it was asked elsewhere or its record is gone. */
export const readAsk = Effect.fn('asks.read')(function* (id: string) {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* recordFileOf(id);
  const text = yield* fs.readFileString(file).pipe(
    Effect.asSome,
    Effect.catchReason('PlatformError', 'NotFound', () => Effect.succeedNone),
    Effect.orDie,
  );
  if (Option.isNone(text)) return Option.none<KeptAsk>();
  const kept = yield* Schema.decodeEffect(KeptAskFileSchema)(text.value).pipe(
    Effect.catchTag('SchemaError', () =>
      Effect.fail(usage(`This file is not an ask baymutt kept: ${file}. Fix or delete it.`)),
    ),
  );
  return Option.some(kept);
});

/** Forgets an ask's record, once nothing in it is left to finish. */
export const forgetAsk = Effect.fn('asks.forget')(function* (id: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.remove(yield* recordFileOf(id)).pipe(
    Effect.catchReason('PlatformError', 'NotFound', () => Effect.void),
    Effect.orDie,
  );
});

/** Where the owner answers an ask: its page under the org it asks in. */
export const askUrl = Effect.fn('asks.url')(function* ({ id, org }: Pick<Ask, 'id' | 'org'>) {
  const { origin } = yield* Settings;
  return `${origin}/orgs/${org.slug}/ask/${id}`;
});

/** The key a step makes or changes, or null for one with no key. */
const keyOf = (step: { readonly type: string; readonly key?: { readonly id: string } }) =>
  step.key?.id ?? null;

/** Whether the store's returned items match what this computer asked for, when kept in the record. */
const hasSameItems = (asked: AskedStep, step: AskStep): boolean => {
  if (asked.items === undefined) return true;
  if (asked.type === 'environments' && step.type === 'environments') {
    const expected = asked.items;
    return (
      step.items.length === expected.length &&
      step.items.every(
        (returned, index) =>
          returned.item === index &&
          returned.op === expected[index]?.op &&
          returned.environmentId === expected[index]?.environmentId,
      )
    );
  }
  if (asked.type === 'access' && step.type === 'access') {
    const expected = asked.items;
    return (
      step.read.length === expected.length &&
      step.read.every(
        (returned, index) =>
          returned.item === index && returned.environmentId === expected[index]?.environmentId,
      )
    );
  }
  if (asked.type === 'change' && step.type === 'change') {
    const expected = asked.items;
    const returned = [
      ...step.read.map(entry => ({ ...entry, op: 'read' as const })),
      ...step.giveBack.map(entry => ({ ...entry, op: 'give-back' as const })),
    ];
    return (
      returned.length === expected.length &&
      returned.every(
        (entry, index) =>
          entry.item === index &&
          entry.op === expected[index]?.op &&
          entry.environmentId === expected[index]?.environmentId,
      )
    );
  }
  if (asked.type === 'secrets' && step.type === 'secrets') {
    const expected = asked.items;
    return (
      step.items.length === expected.length &&
      step.items.every((returned, index) => {
        const want = expected[index];
        if (want === undefined) return false;
        if (
          returned.item !== index ||
          returned.op !== want.op ||
          returned.environmentId !== want.environmentId
        ) {
          return false;
        }
        if (want.storedName !== undefined && returned.name !== want.storedName) return false;
        if (
          want.version !== undefined &&
          (returned.op !== 'rollback' || returned.version !== want.version)
        ) {
          return false;
        }
        if (want.op === 'copy' || want.op === 'move') {
          if (returned.op !== want.op) return false;
          if (
            want.sourceEnvironmentId !== undefined &&
            returned.sourceEnvironmentId !== want.sourceEnvironmentId
          ) {
            return false;
          }
          if (
            want.sourceStoredName !== undefined &&
            returned.sourceName !== want.sourceStoredName
          ) {
            return false;
          }
          if (want.overwrite !== undefined && returned.overwrite !== want.overwrite) {
            return false;
          }
        }
        return true;
      })
    );
  }
  return false;
};

/**
 * The store's answer about `kept`, refused unless it is that ask: the same id, and the same steps
 * in the same order, each of the same type, making or changing the same key, and carrying the same
 * items. Files here are found by those ids, so an answer about another ask could hand out or
 * remove what is not its own.
 */
export const checkAnswer = (kept: KeptAsk, ask: Ask) => {
  const isSame =
    ask.id === kept.id &&
    ask.steps.length === kept.steps.length &&
    ask.steps.every((step, index) => {
      const asked = kept.steps[index]?.asked;
      if (asked === undefined || asked.type !== step.type || step.index !== index) return false;
      if ((asked.type === 'access' || asked.type === 'change') && keyOf(step) !== asked.keyId) {
        return false;
      }
      return hasSameItems(asked, step);
    });
  return isSame
    ? Effect.succeed(ask)
    : Effect.fail(
        new IntegrityError({
          message: `The store answered about ask ${kept.id} with steps that are not the ones asked here. Nothing here was touched.`,
        }),
      );
};

/**
 * What `baymutt ask` tells the agent once it has sent the ask, in the first thing it prints. The
 * CLI cannot tell a foreground run from a background one, so one paragraph serves both: what to do
 * with the link now, and how a run that was cut off is picked up.
 */
export const nextAfterSending = ({
  id,
  isPending,
  shouldWait,
}: {
  readonly id: string;
  readonly isPending: boolean;
  readonly shouldWait: boolean;
}) => {
  if (!isPending) {
    return shouldWait
      ? 'Nothing waits for the owner: this command prints what each step ended as and what each key holds now, then ends.'
      : `Nothing waits for the owner. Run \`baymutt ask wait ${id}\` to check what each key holds now.`;
  }
  if (shouldWait) {
    return `The owner sees only what you write to them, not this output. Show them the link once, alone on the last line of your final reply for this turn: do not send it in an earlier message, do not wait for this command to finish first, and if you already showed it, do not repeat it. This command is still running: it waits for the owner and prints one line per step as they answer it. If your tool call blocked until it ended, it should have been run in the background. If it is stopped first, \`baymutt ask wait ${id}\` picks up every answer and key; nothing is lost.`;
  }
  return `Run \`baymutt ask wait ${id}\` in the background, or after your reply, never blocking before it: a wait that blocks first hides the link. The owner sees only what you write to them, not this output: show them the link once, alone on the last line of your final reply for this turn. Do not send it in an earlier message, and if you already showed it, do not repeat it. Each step waits an hour for them.`;
};
