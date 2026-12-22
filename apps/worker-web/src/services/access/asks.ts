// Asks: what `baymutt ask` makes. A CLI login asks the owner for anything in one org at once: a
// reason and ordered steps (create, delete or restore environments; a new key that reads; a change
// to a key it asked for; values to set, paste, generate, copy, move, delete, roll back or restore). The owner
// approves or rejects each step, and may skip individual items; nothing a kept item names happens before, but for a change that
// only gives access back. Owns `ask`, `ask_step` and `ask_item`.
import {
  type Actor,
  type ActorIdentity,
  AlreadyExistsError,
  type ApproveStepPayload,
  ASK_WAIT_MS,
  type AskStep,
  InvalidRequestError,
  LIMITS,
  LimitReachedError,
  LinkSpentError,
  MAX_ASK_ITEMS,
  type NewAsk,
  NotFoundError,
  OwnerRequiredError,
  type SkippedItem,
  StepNotApprovableError,
} from '@baymutt/api';
import type * as D1Client from '@effect/sql-d1/D1Client';
import { eachIsolated } from '@internal/effect-worker';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import * as SqlSchema from 'effect/sql/SqlSchema';
import type * as Statement from 'effect/sql/Statement';
import { actorOf } from '../actors.ts';
import type { Audit } from '../audit.ts';
import { secretWrites } from '../secret-writes.ts';
import { askApprovals, stepWords } from './ask-approvals.ts';
import { askRows, type ItemRow, StepTypeSchema } from './ask-rows.ts';
import { isLogin, type Lookups, namesNotSealed, outsideKeyOrg } from './rows.ts';
import { credentialTaken, insertCredential, revokeStatements } from './service-accounts.ts';

/** Who expires a step nobody answered, or rejects one nobody is left to answer. */
const SYSTEM_ACTOR: Actor = { kind: 'system', id: 'asks', name: 'baymutt' };

/** How long an ask is kept once its last step closed. */
const KEEP_MS = 7 * 24 * 3600 * 1000;

type ItemOp = ItemRow['op'];

/** One item of a new ask as its row is written, and the path an error names it by. */
type NewItem = {
  readonly path: string;
  readonly stepPosition: number;
  readonly position: number;
  readonly op: ItemOp;
  readonly environmentId: string;
  readonly environmentName: string | null;
  readonly environmentSealedName: string | null;
  readonly secretName: string | null;
  readonly secretSealedName: string | null;
  readonly sealedHint: string | null;
  readonly version: number | null;
  readonly proposedValue: string | null;
  readonly sourceEnvironmentId: string | null;
  readonly sourceSecretName: string | null;
  readonly sourceSecretSealedName: string | null;
  readonly overwrite: number | null;
};

type NewStep = NewAsk['steps'][number];

const blankItem = {
  environmentName: null,
  environmentSealedName: null,
  secretName: null,
  secretSealedName: null,
  sealedHint: null,
  version: null,
  proposedValue: null,
  sourceEnvironmentId: null,
  sourceSecretName: null,
  sourceSecretSealedName: null,
  overwrite: null,
};

/** A step's items as rows, in the order the step lists them. */
const itemsOf = (step: NewStep, stepPosition: number): ReadonlyArray<NewItem> => {
  const at = (field: string, position: number) => `steps[${stepPosition}].${field}[${position}]`;
  switch (step.type) {
    case 'environments':
      return step.items.map((item, position) => ({
        ...blankItem,
        path: at('items', position),
        stepPosition,
        position,
        op: item.op,
        environmentId: item.environmentId,
        ...(item.op === 'create'
          ? { environmentName: item.name, environmentSealedName: item.sealedName }
          : {}),
      }));
    case 'access':
      return step.read.map((environmentId, position) => ({
        ...blankItem,
        path: at('read', position),
        stepPosition,
        position,
        op: 'read' as const,
        environmentId,
      }));
    case 'change':
      return [
        ...step.read.map((environmentId, position) => ({
          ...blankItem,
          path: at('read', position),
          stepPosition,
          position,
          op: 'read' as const,
          environmentId,
        })),
        ...step.giveBack.map((environmentId, position) => ({
          ...blankItem,
          path: at('giveBack', position),
          stepPosition,
          position: step.read.length + position,
          op: 'give-back' as const,
          environmentId,
        })),
      ];
    case 'secrets':
      return step.items.map((item, position) => ({
        ...blankItem,
        path: at('items', position),
        stepPosition,
        position,
        op: item.op,
        environmentId: item.environmentId,
        secretName: item.name,
        ...('sealedName' in item ? { secretSealedName: item.sealedName } : {}),
        ...('sealedHint' in item ? { sealedHint: item.sealedHint ?? null } : {}),
        ...('version' in item ? { version: item.version } : {}),
        ...('value' in item ? { proposedValue: item.value } : {}),
        ...(item.op === 'copy' || item.op === 'move'
          ? {
              sourceEnvironmentId: item.sourceEnvironmentId,
              sourceSecretName: item.sourceName,
              sourceSecretSealedName: item.sourceSealedName,
              overwrite: item.overwrite ? 1 : 0,
            }
          : {}),
      }));
  }
};

/** Whether a change step changes nothing but taking access away, which needs no approval. */
const isGiveBackOnly = (step: NewStep) =>
  step.type === 'change' && step.read.length === 0 && step.end === 'keep';

/** Every item on a read step, preserving its `item` position. */
const askStepItems = (step: AskStep) => {
  switch (step.type) {
    case 'environments':
    case 'secrets':
      return step.items;
    case 'access':
      return step.read;
    case 'change':
      return [...step.read, ...step.giveBack];
  }
};

/** Why `skipped` cannot be applied to `items`, or null when every entry names a distinct item. */
const skippedError = (
  items: ReadonlyArray<ItemRow>,
  skipped: ReadonlyArray<SkippedItem>,
): string | null => {
  const validPositions = new Set(items.map(item => item.position));
  const seen = new Set<number>();
  for (const entry of skipped) {
    if (!validPositions.has(entry.item)) return `This step has no item ${entry.item}.`;
    if (seen.has(entry.item)) return `Item ${entry.item} is listed as skipped more than once.`;
    seen.add(entry.item);
  }
  return null;
};

const answered = (step: AskStep) =>
  new LinkSpentError({
    message: (() => {
      if (step.status === 'expired') {
        return 'This step expired: nobody answered it within an hour of the ask. Its CLI login asks again.';
      }
      if (step.status === 'cancelled') {
        return 'This step was withdrawn: its CLI login cancelled the ask.';
      }
      return `This step was already ${step.status}.`;
    })(),
  });

export const asks = ({
  sql,
  audit,
  lookups,
}: {
  readonly sql: D1Client.D1Client;
  readonly audit: Audit['Service'];
  readonly lookups: Lookups;
}) => {
  const { memberOrg, ownedOrg, approvedServiceAccountIn, underLimit, nameTaken, noChangeWaiting } =
    lookups;
  const { visible, list } = askRows(sql);
  const writes = secretWrites({ sql, audit });
  const { approval, createTaken } = askApprovals({ sql, audit, writes, lookups });

  const environmentRows = SqlSchema.findAll({
    Request: Schema.Struct({ ids: Schema.String, orgId: Schema.String, names: Schema.String }),
    Result: Schema.Struct({
      id: Schema.String,
      orgId: Schema.String,
      name: Schema.String,
      isDeleted: Schema.Finite,
    }),
    // By id in any org, as an id a `create` takes must be free everywhere; by name in this one.
    execute: ({ ids, orgId, names }) =>
      sql`SELECT id, org_id, name, deleted_at IS NOT NULL AS is_deleted FROM environment
          WHERE id IN (SELECT value FROM json_each(${ids}))
            OR (org_id = ${orgId} AND name IN (SELECT value FROM json_each(${names})))`,
  });

  const secretRows = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({
      environmentId: Schema.String,
      name: Schema.String,
      currentVersion: Schema.NullOr(Schema.Finite),
    }),
    execute: slots =>
      sql`SELECT s.environment_id, s.name, s.current_version FROM secret s
          JOIN json_each(${slots}) j ON s.environment_id = json_extract(j.value, '$[0]')
            AND s.name = json_extract(j.value, '$[1]')`,
  });

  const versionRows = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({
      environmentId: Schema.String,
      name: Schema.String,
      version: Schema.Finite,
    }),
    execute: versions =>
      sql`SELECT v.environment_id, v.name, v.version FROM secret_version v
          JOIN json_each(${versions}) j ON v.environment_id = json_extract(j.value, '$[0]')
            AND v.name = json_extract(j.value, '$[1]') AND v.version = json_extract(j.value, '$[2]')`,
  });

  const takenCredentials = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({ id: Schema.String }),
    execute: ids =>
      sql`SELECT id FROM credential WHERE id IN (SELECT value FROM json_each(${ids}))`,
  });

  /** What a key holds now on live environments: what a change adds to and gives back from. */
  const grantsOf = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({ environmentId: Schema.String, canRead: Schema.Finite }),
    execute: keyId =>
      sql`SELECT g.environment_id, g.read_wrap IS NOT NULL AS can_read FROM environment_grant g
          JOIN environment e ON e.id = g.environment_id
          WHERE g.credential_id = ${keyId} AND e.deleted_at IS NULL`,
  });

  /** Asks of an org with a step still waiting for the owner. */
  const waitingAsks = SqlSchema.findAll({
    Request: Schema.Struct({ orgId: Schema.String, expiredBy: Schema.Finite }),
    Result: Schema.Struct({ count: Schema.Finite }),
    execute: ({ orgId, expiredBy }) =>
      sql`SELECT COUNT(*) AS count FROM ask p
          WHERE p.org_id = ${orgId} AND p.cancelled_at IS NULL AND p.created_at > ${expiredBy}
            AND EXISTS (SELECT 1 FROM ask_step s WHERE s.ask_id = p.id AND s.status = 'pending')`,
  });

  /**
   * Steps still pending that the daily run closes: those past their ask's hour, and those of a
   * ask whose CLI login has ended, which nobody is left to answer.
   */
  const stepsToClose = SqlSchema.findAll({
    Request: Schema.Finite,
    Result: Schema.Struct({
      id: Schema.String,
      orgId: Schema.String,
      position: Schema.Finite,
      type: StepTypeSchema,
      keyName: Schema.NullOr(Schema.String),
      hasExpired: Schema.Finite,
    }),
    execute: now =>
      sql`SELECT p.id, p.org_id, s.position, s.type, k.name AS key_name,
            p.created_at <= ${now - ASK_WAIT_MS} AS has_expired
          FROM ask p JOIN ask_step s ON s.ask_id = p.id
          JOIN credential m ON m.id = p.credential_id
          LEFT JOIN credential k ON k.id = s.key_id
          WHERE s.status = 'pending'
            AND (p.created_at <= ${now - ASK_WAIT_MS}
              OR (m.expires_at IS NOT NULL AND m.expires_at <= ${now}))
          ORDER BY p.id, s.position`,
  });

  /** A step still waiting at `now`: pending, in an ask neither withdrawn nor past its hour. */
  const isStepPending = (askId: string, position: number, now: number) =>
    sql`EXISTS (SELECT 1 FROM ask_step s JOIN ask p ON p.id = s.ask_id
      WHERE s.ask_id = ${askId} AND s.position = ${position} AND s.status = 'pending'
        AND p.cancelled_at IS NULL AND p.created_at > ${now - ASK_WAIT_MS})`;

  /** The steps the answer `answerId` took out of pending. */
  const answeredBy = (askId: string, answerId: string) =>
    sql`SELECT position FROM ask_step WHERE ask_id = ${askId} AND answer_id = ${answerId}`;

  const hasAnswered = (askId: string, answerId: string) =>
    sql`EXISTS (${answeredBy(askId, answerId)})`;

  /**
   * What closing steps unapproved writes beside their status: their proposed values and hints go, and a key
   * an `access` step made is revoked, as a rejected request's is. All only if `answerId` took.
   */
  const closingStatements = (askId: string, answerId: string, now: number) => [
    sql`UPDATE ask_item SET proposed_value = NULL, sealed_hint = NULL
        WHERE ask_id = ${askId} AND step_position IN (${answeredBy(askId, answerId)})`,
    ...revokeStatements(sql, {
      ids: sql`SELECT key_id FROM ask_step
        WHERE ask_id = ${askId} AND answer_id = ${answerId} AND type = 'access'`,
      now,
      onlyIf: hasAnswered(askId, answerId),
    }),
  ];

  const ownersStep = Effect.fnUntraced(function* (
    actor: ActorIdentity,
    id: string,
    index: number,
    what: string,
  ) {
    if (actor._tag !== 'Owner') {
      return yield* new OwnerRequiredError({
        message: `Only the owner ${what}, from the dashboard.`,
      });
    }
    const loaded = yield* visible(actor, id);
    yield* ownedOrg(actor, loaded.ask.org.id, what);
    const step = loaded.ask.steps[index];
    const row = loaded.steps[index];
    if (step === undefined || row === undefined) {
      return yield* new NotFoundError({
        message: `This ask has ${loaded.ask.steps.length} steps, numbered from 0.`,
      });
    }
    return { loaded, step, row };
  });

  /** Why a step (with `skippedSet` excluded) cannot be approved now, or nothing when it can. */
  const notApprovable = (step: AskStep, skippedSet: ReadonlySet<number>) => {
    if (step.canOnlyReject) {
      return new StepNotApprovableError({
        message: `Something step ${step.index} needs is gone: an environment that was skipped, rejected or removed, a secret that moved, or a key that ended or was revoked. It can only be rejected; the CLI login asks again.`,
      });
    }
    const keptItems = askStepItems(step).filter(item => !skippedSet.has(item.item));
    const waitsFor = [...new Set(keptItems.flatMap(item => item.waitsFor))].toSorted(
      (one, other) => one - other,
    );
    if (waitsFor.length > 0) {
      return new StepNotApprovableError({
        message: `Step ${step.index} waits for step ${waitsFor.join(', ')}, which creates or restores an environment it names. Approve or reject that first, or skip the waiting items.`,
      });
    }
    if (keptItems.some(item => item.isUnavailable)) {
      return new StepNotApprovableError({
        message: `An item kept in step ${step.index} is unavailable: what it names is gone or moved. Skip it or reject the step.`,
      });
    }
    return null;
  };

  /** Why a kept `copy`/`move` item cannot land because its destination now exists live. */
  const overwriteConflict = (keptItems: ReadonlyArray<ItemRow>) => {
    const blocked = keptItems.find(
      item =>
        (item.op === 'copy' || item.op === 'move') &&
        item.overwrite === 0 &&
        item.hasEnvironment === 1 &&
        item.isEnvironmentDeleted === 0 &&
        item.hasSecret === 1 &&
        item.currentVersion !== null,
    );
    if (blocked === undefined) return null;
    return new AlreadyExistsError({
      message:
        'A live secret by this name already exists in the destination environment. Pass `"overwrite": true` to replace it.',
    });
  };

  /** Why an approval's batch did not take, read again after it. */
  const failure = Effect.fnUntraced(function* (
    actor: ActorIdentity,
    id: string,
    index: number,
    answer: ApproveStepPayload,
    skippedSet: ReadonlySet<number>,
  ) {
    const loaded = yield* visible(actor, id).pipe(Effect.orDie);
    const { ask } = loaded;
    const keptItems = loaded.items.filter(
      item => item.stepPosition === index && !skippedSet.has(item.position),
    );
    const step = ask.steps[index];
    if (step === undefined) return yield* Effect.die(`ask ${id} lost step ${index}`);
    if (step.status !== 'pending') return yield* answered(step);
    if (answer.type === 'secrets') {
      const conflict = overwriteConflict(keptItems);
      if (conflict !== null) return yield* conflict;
    }
    const blocked = notApprovable(step, skippedSet);
    if (blocked !== null) return yield* blocked;
    if (answer.type === 'environments') {
      const taken = yield* createTaken({ loaded, items: keptItems });
      if (taken !== null) return yield* taken;
    }
    if (answer.type === 'secrets' && step.type === 'secrets') {
      for (const value of answer.values) {
        const item = step.items.find(entry => entry.item === value.item);
        if (
          item !== undefined &&
          'nextVersion' in item &&
          (item.nextVersion !== value.version || item.keyVersion !== value.keyVersion)
        ) {
          return yield* yield* writes.conflict(item);
        }
        if (
          item !== undefined &&
          (item.op === 'copy' || item.op === 'move') &&
          item.sourceCurrentVersion !== value.sourceVersion
        ) {
          return yield* yield* writes.conflict({
            environmentId: item.sourceEnvironmentId,
            name: item.sourceName,
          });
        }
      }
    }
    return yield* new StepNotApprovableError({
      message: `What step ${index} names changed while it was being approved. Read the ask again.`,
    });
  });

  return {
    listAsks: Effect.fn('Access.listAsks')(function* ({
      actor,
      orgId,
    }: {
      readonly actor: ActorIdentity;
      readonly orgId: string | null;
    }) {
      return yield* list(actor, orgId);
    }),

    getAsk: Effect.fn('Access.getAsk')(function* ({
      actor,
      id,
    }: {
      readonly actor: ActorIdentity;
      readonly id: string;
    }) {
      return (yield* visible(actor, id)).ask;
    }),

    createAsk: Effect.fn('Access.createAsk')(function* ({
      actor,
      ask,
    }: {
      readonly actor: ActorIdentity;
      readonly ask: NewAsk;
    }) {
      if (actor._tag !== 'Credential' || !isLogin(actor)) {
        return yield* new OwnerRequiredError({
          message:
            actor._tag === 'Owner'
              ? 'An ask is a CLI login’s: it asks the owner. The owner does what an ask would from the dashboard.'
              : 'A key cannot ask the owner. Ask from a CLI login: `baymutt ask`.',
        });
      }
      const login = actor.credentialId;
      const org = yield* memberOrg(actor, ask.orgId);
      if (!org.areNamesSealed) return yield* namesNotSealed(org.slug);
      const invalid = (message: string) => new InvalidRequestError({ message });
      const items = ask.steps.flatMap((step, position) => itemsOf(step, position));
      if (items.length > MAX_ASK_ITEMS) {
        return yield* invalid(
          `An ask names up to ${MAX_ASK_ITEMS} things across its steps, and this one names ${items.length}. Ask for the rest in another ask.`,
        );
      }

      const creates = items.filter(item => item.op === 'create');
      const environmentIds = [
        ...new Set(
          items.flatMap(item =>
            item.sourceEnvironmentId === null
              ? [item.environmentId]
              : [item.environmentId, item.sourceEnvironmentId],
          ),
        ),
      ];
      const environments = yield* environmentRows({
        ids: JSON.stringify(environmentIds),
        orgId: ask.orgId,
        names: JSON.stringify(creates.map(item => item.environmentName)),
      }).pipe(Effect.orDie);
      /** An environment of the ask's org, as it is now. */
      const inOrg = (environmentId: string) =>
        environments.find(row => row.id === environmentId && row.orgId === ask.orgId);
      /** Whether an earlier step creates it. */
      const isCreated = (environmentId: string, before: number) =>
        items.some(
          item =>
            item.stepPosition < before &&
            item.environmentId === environmentId &&
            item.secretName === null &&
            item.op === 'create',
        );
      /** Whether an earlier step restores it from the bin. */
      const isRestored = (environmentId: string, before: number) =>
        items.some(
          item =>
            item.stepPosition < before &&
            item.environmentId === environmentId &&
            // A secret's restore names an environment too, and brings none back.
            item.secretName === null &&
            item.op === 'restore',
        );
      /** Whether an earlier step creates or restores it, which leaves it live once approved. */
      const isBrought = (environmentId: string, before: number) =>
        isCreated(environmentId, before) || isRestored(environmentId, before);

      const slotsNamed = items.flatMap(item => {
        if (item.op === 'delete' || item.op === 'restore' || item.op === 'rollback') {
          return [[item.environmentId, item.secretName] as const];
        }
        if (item.op === 'copy' || item.op === 'move') {
          return [
            [item.environmentId, item.secretName] as const,
            [item.sourceEnvironmentId, item.sourceSecretName] as const,
          ];
        }
        return [];
      });
      const [secrets, versions] = yield* Effect.all(
        [
          secretRows(JSON.stringify(slotsNamed)),
          versionRows(
            JSON.stringify(
              items
                .filter(item => item.op === 'rollback')
                .map(item => [item.environmentId, item.secretName, item.version]),
            ),
          ),
        ],
        { concurrency: 2 },
      ).pipe(Effect.orDie);

      for (const [index, step] of ask.steps.entries()) {
        const own = items.filter(item => item.stepPosition === index);
        const named = own.map(item =>
          step.type === 'secrets'
            ? `${item.environmentId}\u0000${item.secretName}`
            : item.environmentId,
        );
        if (new Set(named).size !== named.length) {
          return yield* invalid(
            step.type === 'secrets'
              ? `steps[${index}]: a step names each secret once.`
              : `steps[${index}]: a step names each environment once.`,
          );
        }
        const targetSlots = new Set(named);
        const moveSources = new Set<string>();
        for (const item of own) {
          const environment = inOrg(item.environmentId);
          if (item.op === 'create') {
            const earlier = creates.filter(other => other.stepPosition < index);
            if (
              earlier.some(
                other =>
                  other.environmentId === item.environmentId ||
                  other.environmentName === item.environmentName,
              )
            ) {
              return yield* new AlreadyExistsError({
                message: `${item.path}: an earlier step creates an environment with this id or name.`,
              });
            }
            // Two of one name in a step would make one and be approved as both.
            if (
              own.some(
                other =>
                  other !== item &&
                  other.op === 'create' &&
                  other.environmentName === item.environmentName,
              )
            ) {
              return yield* new AlreadyExistsError({
                message: `${item.path}: this step already creates an environment with this name.`,
              });
            }
            if (
              environments.some(
                row =>
                  row.id === item.environmentId ||
                  (row.orgId === ask.orgId && row.name === item.environmentName),
              )
            ) {
              return yield* yield* nameTaken({
                id: item.environmentId,
                orgId: ask.orgId,
                orgSlug: org.slug,
                name: item.environmentName ?? '',
              });
            }
            continue;
          }
          if (item.op === 'restore' && step.type === 'environments') {
            if (environment?.isDeleted !== 1) {
              return yield* new NotFoundError({
                message: `${item.path}: no environment in the bin of ${org.slug} has this id. See the bin with \`baymutt bin list\`.`,
              });
            }
            continue;
          }
          if (item.op === 'give-back') continue;
          if (item.op === 'copy' || item.op === 'move') {
            const sourceEnvironmentId = item.sourceEnvironmentId;
            const sourceSecretName = item.sourceSecretName;
            if (
              sourceEnvironmentId === null ||
              sourceSecretName === null ||
              item.overwrite === null
            ) {
              return yield* invalid(`${item.path}: a ${item.op} item must name its source secret.`);
            }
            if (
              sourceEnvironmentId === item.environmentId &&
              sourceSecretName === item.secretName
            ) {
              return yield* invalid(`${item.path}: cannot ${item.op} a secret onto itself.`);
            }
            const sourceSlot = `${sourceEnvironmentId}\u0000${sourceSecretName}`;
            if (targetSlots.has(sourceSlot)) {
              return yield* invalid(
                `${item.path}: a step cannot ${item.op} from a secret that another item in the same step modifies.`,
              );
            }
            if (item.op === 'move') {
              if (moveSources.has(sourceSlot)) {
                return yield* invalid(
                  `${item.path}: a step can move a secret only once. Use \`copy\` for additional destinations.`,
                );
              }
              moveSources.add(sourceSlot);
            }
            if (environment?.isDeleted !== 0 && !isBrought(item.environmentId, index)) {
              return yield* new NotFoundError({
                message: `${item.path}: no live environment of ${org.slug} has this id, and no earlier step creates or restores it. List them with \`baymutt env list\`.`,
              });
            }
            const sourceEnvironment = inOrg(sourceEnvironmentId);
            if (sourceEnvironment?.isDeleted !== 0 && !isRestored(sourceEnvironmentId, index)) {
              return yield* new NotFoundError({
                message: `${item.path}: no live environment of ${org.slug} has this source id, and no earlier step restores it. List them with \`baymutt env list\`.`,
              });
            }
            const sourceSecret = secrets.find(
              row => row.environmentId === sourceEnvironmentId && row.name === sourceSecretName,
            );
            if (sourceSecret === undefined || sourceSecret.currentVersion === null) {
              return yield* new NotFoundError({
                message: `${item.path}: the source environment has no live secret by this name to ${item.op}. List them with \`baymutt secret list <environment>\`.`,
              });
            }
            const destSecret = secrets.find(
              row => row.environmentId === item.environmentId && row.name === item.secretName,
            );
            const isDestLive =
              !isCreated(item.environmentId, index) &&
              destSecret !== undefined &&
              destSecret.currentVersion !== null;
            if (item.overwrite === 0 && isDestLive) {
              return yield* new AlreadyExistsError({
                message: `${item.path}: a live secret by this name already exists in the destination environment. Pass \`"overwrite": true\` to replace it.`,
              });
            }
            if (item.overwrite === 1 && !isDestLive) {
              return yield* new NotFoundError({
                message: `${item.path}: no live secret by this name exists in the destination environment to overwrite. Omit \`overwrite\` or set it to \`false\`.`,
              });
            }
            continue;
          }
          if (environment?.isDeleted !== 0 && !isBrought(item.environmentId, index)) {
            return yield* new NotFoundError({
              message: `${item.path}: no live environment of ${org.slug} has this id, and no earlier step creates or restores it. List them with \`baymutt env list\`.`,
            });
          }
          if (item.op === 'delete' || item.op === 'restore' || item.op === 'rollback') {
            if (step.type !== 'secrets') continue;
            const secret = secrets.find(
              row => row.environmentId === item.environmentId && row.name === item.secretName,
            );
            const isReady = (() => {
              if (item.op === 'delete') {
                return secret !== undefined && secret.currentVersion !== null;
              }
              if (item.op === 'restore') {
                return secret !== undefined && secret.currentVersion === null;
              }
              return versions.some(
                row =>
                  row.environmentId === item.environmentId &&
                  row.name === item.secretName &&
                  row.version === item.version,
              );
            })();
            if (!isReady) {
              return yield* new NotFoundError({
                message: (() => {
                  if (item.op === 'delete') {
                    return `${item.path}: this environment has no secret by this name to delete. List them with \`baymutt secret list <environment>\`.`;
                  }
                  if (item.op === 'restore') {
                    return `${item.path}: no secret by this name is in this environment’s bin. See it with \`baymutt bin list\`.`;
                  }
                  return `${item.path}: this secret has no version ${item.version}. See its history with \`baymutt secret history\`.`;
                })(),
              });
            }
          }
        }
        if (step.type !== 'change') continue;
        const key = yield* approvedServiceAccountIn(actor.accountId, step.keyId).pipe(
          Effect.catchTag('NotFoundError', () => Effect.succeed(null)),
        );
        if (key === null || key.parentId !== login) {
          return yield* new NotFoundError({
            message: `steps[${index}].keyId: no key this CLI login asked for, approved and not revoked, has this id. List them with \`baymutt key list\`.`,
          });
        }
        if (key.orgId !== ask.orgId) {
          return yield* invalid(
            `steps[${index}]: ${outsideKeyOrg(key.orgSlug ?? 'another org', 'an ask changes keys of its own org only')}`,
          );
        }
        const now = yield* Clock.currentTimeMillis;
        if (key.expiresAt !== null && key.expiresAt <= now) {
          return yield* invalid(
            `steps[${index}]: ${key.name} has ended, so it does not change. Ask for a new key in an \`access\` step.`,
          );
        }
        if (
          ask.steps.some(
            (other, position) =>
              position !== index && other.type === 'change' && other.keyId === step.keyId,
          )
        ) {
          return yield* invalid(`steps[${index}]: an ask changes each key in one step.`);
        }
        yield* noChangeWaiting(key);
        if (step.read.length === 0 && step.giveBack.length === 0 && step.end === 'keep') {
          return yield* invalid(
            `steps[${index}]: a change reads more, gives some back, or asks for a new end.`,
          );
        }
        const held = new Map(
          (yield* grantsOf(key.id).pipe(Effect.orDie)).map(grant => [
            grant.environmentId,
            grant.canRead === 1,
          ]),
        );
        for (const item of own) {
          if (item.op === 'read' && held.get(item.environmentId) === true) {
            return yield* invalid(`${item.path}: ${key.name} already reads this environment.`);
          }
          if (item.op === 'give-back' && !held.has(item.environmentId)) {
            return yield* invalid(
              `${item.path}: ${key.name} does not hold this environment. See what it holds with \`baymutt key list\`.`,
            );
          }
        }
      }

      const accessSteps = ask.steps.flatMap(step => (step.type === 'access' ? [step] : []));
      const keyIds = accessSteps.map(step => step.key.id);
      if (new Set(keyIds).size !== keyIds.length) {
        return yield* invalid('Each `access` step makes a key of its own: give each a new id.');
      }
      if ((yield* takenCredentials(JSON.stringify(keyIds)).pipe(Effect.orDie)).length > 0) {
        return yield* credentialTaken();
      }
      if (accessSteps.length > 0) {
        yield* underLimit(actor.accountId, 'serviceAccounts', accessSteps.length);
      }
      // Counted before the write, so two at once can overshoot by one: a cap on growth.
      const [waiting] = yield* waitingAsks({
        orgId: ask.orgId,
        expiredBy: (yield* Clock.currentTimeMillis) - ASK_WAIT_MS,
      }).pipe(Effect.orDie);
      if ((waiting?.count ?? 0) >= LIMITS.waitingAsksPerOrg) {
        return yield* new LimitReachedError({
          limit: LIMITS.waitingAsksPerOrg,
          message: `Up to ${LIMITS.waitingAsksPerOrg} asks wait for the owner in one org at once. Withdraw one with \`baymutt ask cancel <id>\`, or wait for the owner to answer.`,
        });
      }

      const now = yield* Clock.currentTimeMillis;
      const by = actorOf(actor);
      const made = sql`EXISTS (SELECT 1 FROM ask
        WHERE id = ${ask.id} AND credential_id = ${login} AND created_at = ${now})`;
      const keyOf = (step: NewStep) => {
        if (step.type === 'access') return step.key.id;
        if (step.type === 'change') return step.keyId;
        return null;
      };
      const endOf = (step: NewStep) => {
        if (step.type !== 'access' && step.type !== 'change') {
          return { keyEnd: null, lifetime: null };
        }
        if (typeof step.end === 'number') return { keyEnd: 'after', lifetime: step.end };
        return { keyEnd: step.end, lifetime: null };
      };
      const stepRows = ask.steps.map((step, position) => ({
        position,
        type: step.type,
        reason: step.reason ?? null,
        status: isGiveBackOnly(step) ? 'applied' : 'pending',
        keyId: keyOf(step),
        ...endOf(step),
        command: step.type === 'access' ? step.command : null,
        resolvedAt: isGiveBackOnly(step) ? now : null,
      }));
      const field = (name: string) => sql`json_extract(j.value, ${`$.${name}`})`;
      // A proposed value is bound on its own: a list of them could outgrow one parameter.
      const withValue = items.filter(item => item.proposedValue !== null);
      const itemStatement = (rows: Statement.Fragment) =>
        sql`INSERT OR IGNORE INTO ask_item
              (ask_id, step_position, position, op, environment_id, environment_name,
               environment_sealed_name, secret_name, secret_sealed_name, sealed_hint, version,
               proposed_value, source_environment_id, source_secret_name,
               source_secret_sealed_name, overwrite)
            SELECT ${ask.id}, ${field('stepPosition')}, ${field('position')}, ${field('op')},
              ${field('environmentId')}, ${field('environmentName')},
              ${field('environmentSealedName')}, ${field('secretName')},
              ${field('secretSealedName')}, ${field('sealedHint')}, ${field('version')},
              ${field('proposedValue')}, ${field('sourceEnvironmentId')},
              ${field('sourceSecretName')}, ${field('sourceSecretSealedName')},
              ${field('overwrite')}
            FROM ${rows} WHERE ${made}`;
      const giveBacks = ask.steps.flatMap((step, position) =>
        isGiveBackOnly(step) && step.type === 'change'
          ? step.giveBack.map(environmentId => ({ keyId: step.keyId, position, environmentId }))
          : [],
      );
      const keyNames = new Map(
        yield* Effect.forEach(
          [...new Set(giveBacks.map(giveBack => giveBack.keyId))],
          keyId =>
            approvedServiceAccountIn(actor.accountId, keyId).pipe(
              Effect.orDie,
              Effect.map(key => [keyId, key.name] as const),
            ),
          { concurrency: 1 },
        ),
      );

      // One batch: the ask, the keys its `access` steps make (which hold nothing until their step
      // is approved), its steps and items, and what a give-back-only change does at once.
      const [inserted] = yield* sql
        .batch([
          sql`INSERT INTO ask (id, org_id, credential_id, reason, created_at)
              SELECT ${ask.id}, ${ask.orgId}, ${login}, ${ask.reason}, ${now}
              WHERE NOT EXISTS (SELECT 1 FROM credential
                                WHERE id IN (SELECT value FROM json_each(${JSON.stringify(keyIds)})))
                -- The login may have been revoked since this request was recognised: an ask made
                -- after that would outlive it, with a key nothing revokes.
                AND EXISTS (SELECT 1 FROM credential WHERE id = ${login} AND revoked_at IS NULL)
              ON CONFLICT (id) DO NOTHING
              RETURNING id`,
          ...accessSteps.map(({ key: { vouchers, ...key }, command, reason }) =>
            insertCredential(sql, {
              accountId: actor.accountId,
              credential: { ...key, description: reason ?? ask.reason },
              now,
              parentId: login,
              vouchers,
              // A key piped into a command is for another system, one kept in a file for the agent.
              intent: command === null ? 'agent' : 'service-account',
              orgId: ask.orgId,
              onlyIf: made,
            }),
          ),
          sql`INSERT OR IGNORE INTO ask_step
                (ask_id, position, type, reason, status, key_id, key_end, lifetime, command,
                 resolved_at)
              SELECT ${ask.id}, ${field('position')}, ${field('type')}, ${field('reason')},
                ${field('status')}, ${field('keyId')}, ${field('keyEnd')}, ${field('lifetime')},
                ${field('command')}, ${field('resolvedAt')}
              FROM json_each(${JSON.stringify(stepRows)}) j WHERE ${made}`,
          itemStatement(
            sql`json_each(${JSON.stringify(
              items.filter(item => item.proposedValue === null).map(({ path: _, ...item }) => item),
            )}) j`,
          ),
          ...withValue.map(({ path: _, ...item }) =>
            itemStatement(sql`json_each(json_array(json(${JSON.stringify(item)}))) j`),
          ),
          ...(yield* Effect.forEach(
            giveBacks,
            Effect.fnUntraced(function* ({ keyId, environmentId }) {
              return [
                yield* audit.entry(
                  {
                    orgId: ask.orgId,
                    actor: by,
                    action: 'grant.remove',
                    environmentId,
                    detail: keyNames.get(keyId) ?? keyId,
                  },
                  sql`${made} AND EXISTS (SELECT 1 FROM environment_grant
                    WHERE environment_id = ${environmentId} AND credential_id = ${keyId})`,
                ),
                sql`DELETE FROM environment_grant
                    WHERE environment_id = ${environmentId} AND credential_id = ${keyId}
                      AND ${made}`,
              ];
            }),
            { concurrency: 1 },
          )).flat(),
          yield* audit.entry(
            { orgId: ask.orgId, actor: by, action: 'ask.create', detail: ask.reason },
            made,
          ),
        ])
        .pipe(Effect.orDie);
      if ((inserted ?? []).length === 0) {
        if ((yield* takenCredentials(JSON.stringify(keyIds)).pipe(Effect.orDie)).length > 0) {
          return yield* credentialTaken();
        }
        return yield* new AlreadyExistsError({
          message: 'An ask with this id exists. Ask again: a new ask gets a new id.',
        });
      }
      return (yield* visible(actor, ask.id).pipe(Effect.orDie)).ask;
    }),

    approveStep: Effect.fn('Access.approveStep')(function* ({
      actor,
      id,
      index,
      answer,
    }: {
      readonly actor: ActorIdentity;
      readonly id: string;
      readonly index: number;
      readonly answer: ApproveStepPayload;
    }) {
      const { loaded, step, row } = yield* ownersStep(actor, id, index, 'approves an ask’s step');
      if (step.status !== 'pending') return yield* answered(step);
      if (answer.type !== step.type) {
        return yield* new InvalidRequestError({
          message: `Step ${index} is a \`${step.type}\` step, and this approves a \`${answer.type}\` one. Read the ask again.`,
        });
      }
      const stepItems = loaded.items.filter(item => item.stepPosition === index);
      const skipped = answer.skipped ?? [];
      const skippedValidationError = skippedError(stepItems, skipped);
      if (skippedValidationError !== null) {
        return yield* new InvalidRequestError({ message: skippedValidationError });
      }
      const skippedSet = new Set(skipped.map(entry => entry.item));
      const keptItems = stepItems.filter(item => !skippedSet.has(item.position));
      if (answer.type === 'secrets') {
        const conflict = overwriteConflict(keptItems);
        if (conflict !== null) return yield* conflict;
      }
      const blocked = notApprovable(step, skippedSet);
      if (blocked !== null) return yield* blocked;
      const hasRemainingEffect =
        keptItems.length > 0 || (answer.type === 'change' && answer.expiresAt !== undefined);
      if (!hasRemainingEffect) {
        return yield* new InvalidRequestError({
          message: 'Nothing is left to approve; reject the step instead.',
        });
      }
      const now = yield* Clock.currentTimeMillis;
      const answerId = crypto.randomUUID();
      const took = sql`EXISTS (SELECT 1 FROM ask_step
        WHERE ask_id = ${id} AND position = ${index} AND answer_id = ${answerId})`;
      const by = actorOf(actor);
      const { precondition, effects, detail } = yield* approval(
        {
          loaded,
          step,
          row,
          items: keptItems,
          actor: by,
          accountId: actor.accountId,
          now,
          took,
        },
        answer,
      );
      const skippedWithoutNote = skipped
        .filter(entry => entry.note === undefined)
        .map(entry => entry.item);
      const skippedWithNote = skipped.flatMap(entry =>
        entry.note === undefined ? [] : [{ item: entry.item, note: entry.note }],
      );
      // One batch. The first statement decides it, before anything is written: the step is still
      // pending and every kept item is as approving it needs. The rest is conditioned on that.
      const [approved] = yield* sql
        .batch([
          sql`UPDATE ask_step
              SET status = 'approved', resolved_at = ${now}, note = ${answer.note ?? null},
                answer_id = ${answerId}
              WHERE ask_id = ${id} AND position = ${index} AND ${isStepPending(id, index, now)}
                AND ${precondition}
              RETURNING position`,
          sql`UPDATE ask_item SET proposed_value = NULL, sealed_hint = NULL, status = 'approved'
              WHERE ask_id = ${id} AND step_position = ${index} AND ${took}`,
          ...(skippedWithoutNote.length > 0
            ? [
                sql`UPDATE ask_item SET status = 'skipped'
                    WHERE ask_id = ${id} AND step_position = ${index}
                      AND position IN (SELECT value FROM json_each(${JSON.stringify(skippedWithoutNote)}))
                      AND ${took}`,
              ]
            : []),
          ...skippedWithNote.map(
            ({ item, note }) =>
              sql`UPDATE ask_item SET status = 'skipped', note = ${note}
                  WHERE ask_id = ${id} AND step_position = ${index} AND position = ${item}
                    AND ${took}`,
          ),
          ...effects,
          yield* audit.entry(
            { orgId: loaded.ask.org.id, actor: by, action: 'step.approve', detail },
            took,
          ),
        ])
        .pipe(Effect.orDie);
      if ((approved ?? []).length === 0) {
        return yield* failure(actor, id, index, answer, skippedSet);
      }
      return (yield* visible(actor, id).pipe(Effect.orDie)).ask;
    }),

    rejectStep: Effect.fn('Access.rejectStep')(function* ({
      actor,
      id,
      index,
      note,
      skipped,
    }: {
      readonly actor: ActorIdentity;
      readonly id: string;
      readonly index: number;
      readonly note: string | null;
      readonly skipped: ReadonlyArray<SkippedItem>;
    }) {
      const { loaded, step, row } = yield* ownersStep(actor, id, index, 'rejects an ask’s step');
      if (step.status !== 'pending') return yield* answered(step);
      const stepItems = loaded.items.filter(item => item.stepPosition === index);
      const skippedValidationError = skippedError(stepItems, skipped);
      if (skippedValidationError !== null) {
        return yield* new InvalidRequestError({ message: skippedValidationError });
      }
      const now = yield* Clock.currentTimeMillis;
      const answerId = crypto.randomUUID();
      const took = hasAnswered(id, answerId);
      const [rejected] = yield* sql
        .batch([
          sql`UPDATE ask_step
              SET status = 'rejected', resolved_at = ${now}, note = ${note}, answer_id = ${answerId}
              WHERE ask_id = ${id} AND position = ${index} AND ${isStepPending(id, index, now)}
              RETURNING position`,
          ...closingStatements(id, answerId, now),
          ...skipped.map(
            entry =>
              sql`UPDATE ask_item SET status = 'skipped', note = ${entry.note ?? null}
                  WHERE ask_id = ${id} AND step_position = ${index} AND position = ${entry.item}
                    AND ${took}`,
          ),
          yield* audit.entry(
            {
              orgId: loaded.ask.org.id,
              actor: actorOf(actor),
              action: 'step.reject',
              detail: stepWords(row),
            },
            took,
          ),
        ])
        .pipe(Effect.orDie);
      if ((rejected ?? []).length === 0) {
        const after = (yield* visible(actor, id).pipe(Effect.orDie)).ask.steps[index];
        return yield* after === undefined ? Effect.die(`ask ${id} lost a step`) : answered(after);
      }
      return (yield* visible(actor, id).pipe(Effect.orDie)).ask;
    }),

    cancelAsk: Effect.fn('Access.cancelAsk')(function* ({
      actor,
      id,
    }: {
      readonly actor: ActorIdentity;
      readonly id: string;
    }) {
      if (actor._tag === 'Owner') {
        return yield* new OwnerRequiredError({
          message:
            'An ask is withdrawn by the CLI login that made it. The owner rejects its steps instead.',
        });
      }
      // A CLI login sees only the asks it made, so one it reaches is its own to withdraw.
      const { ask } = yield* visible(actor, id);
      const spent = new LinkSpentError({
        message: 'No step of this ask still waits: each was answered, withdrawn or has expired.',
      });
      if (!ask.steps.some(step => step.status === 'pending')) return yield* spent;
      const now = yield* Clock.currentTimeMillis;
      const answerId = crypto.randomUUID();
      const took = hasAnswered(id, answerId);
      const [cancelled] = yield* sql
        .batch([
          sql`UPDATE ask_step SET status = 'cancelled', resolved_at = ${now}, answer_id = ${answerId}
              WHERE ask_id = ${id} AND status = 'pending'
                AND EXISTS (SELECT 1 FROM ask WHERE id = ${id} AND cancelled_at IS NULL
                  AND created_at > ${now - ASK_WAIT_MS})
              RETURNING position`,
          sql`UPDATE ask SET cancelled_at = ${now} WHERE id = ${id} AND ${took}`,
          ...closingStatements(id, answerId, now),
          yield* audit.entry(
            {
              orgId: ask.org.id,
              actor: actorOf(actor),
              action: 'ask.cancel',
              detail: ask.reason,
            },
            took,
          ),
        ])
        .pipe(Effect.orDie);
      if ((cancelled ?? []).length === 0) return yield* spent;
      return (yield* visible(actor, id).pipe(Effect.orDie)).ask;
    }),

    /**
     * The daily run's part. A step nobody answered within `ASK_WAIT_MS` of its ask has expired
     * already, as everything that reads it sees: here its row says so, its proposed values and
     * hints go, and a key it would have made is revoked. A step of an ask whose CLI login has ended is rejected
     * the same way, as revoking the login does. An ask whose last step closed 7 days ago goes.
     */
    sweepAsks: Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const byAsk = Map.groupBy(yield* stepsToClose(now).pipe(Effect.orDie), step => step.id);
      const asks = [...byAsk].map(([id, steps]) => ({
        id,
        steps,
        hasExpired: steps.some(step => step.hasExpired === 1),
      }));
      yield* eachIsolated({
        sweep: 'ask to close',
        rows: asks,
        run: ({ id, steps, hasExpired }) =>
          Effect.gen(function* () {
            const answerId = crypto.randomUUID();
            const isDue = hasExpired
              ? sql`p.created_at <= ${now - ASK_WAIT_MS}`
              : sql`m.expires_at IS NOT NULL AND m.expires_at <= ${now}`;
            yield* sql
              .batch([
                sql`UPDATE ask_step
                    SET status = ${hasExpired ? 'expired' : 'rejected'}, resolved_at = ${now},
                      answer_id = ${answerId}
                    WHERE ask_id = ${id} AND status = 'pending'
                      AND EXISTS (SELECT 1 FROM ask p JOIN credential m ON m.id = p.credential_id
                        WHERE p.id = ${id} AND ${isDue})`,
                ...closingStatements(id, answerId, now),
                ...(yield* Effect.forEach(
                  steps,
                  step =>
                    audit.entry(
                      {
                        orgId: step.orgId,
                        actor: SYSTEM_ACTOR,
                        action: hasExpired ? 'step.expire' : 'step.reject',
                        detail: stepWords(step),
                      },
                      sql`EXISTS (SELECT 1 FROM ask_step WHERE ask_id = ${id}
                        AND position = ${step.position} AND answer_id = ${answerId})`,
                    ),
                  { concurrency: 1 },
                )),
              ])
              .pipe(Effect.orDie);
          }),
      });
      const removed = yield* sql`DELETE FROM ask WHERE NOT EXISTS (SELECT 1 FROM ask_step
          WHERE ask_id = ask.id AND (status = 'pending' OR resolved_at > ${now - KEEP_MS}))
          RETURNING id`.pipe(Effect.orDie);
      const counts = {
        expired: asks.filter(ask => ask.hasExpired).length,
        rejected: asks.filter(ask => !ask.hasExpired).length,
        removed: removed.length,
      };
      yield* Effect.logInfo('asks swept', counts);
      return counts;
    }).pipe(Effect.withSpan('Access.sweepAsks')),
  };
};
