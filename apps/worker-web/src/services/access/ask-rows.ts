// How asks are read: the rows of `ask`, `ask_step` and `ask_item`, joined to the environments,
// secrets and keys they name as those are now. A step still pending past the ask's hour reads as
// expired from that moment; what it waits for and whether it can only be rejected are worked out
// here, on every read, from the environments as they are then.
import {
  type ActorIdentity,
  ASK_WAIT_MS,
  type Ask,
  type AskStep,
  type CredentialGrantSchema,
  NotFoundError,
  type StepStatus,
} from '@baymutt/api';
import type * as D1Client from '@effect/sql-d1/D1Client';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import * as SqlSchema from 'effect/sql/SqlSchema';
import { isLogin, orgsOf } from './rows.ts';

export const StepTypeSchema = Schema.Literals(['environments', 'access', 'change', 'secrets']);
export type StepType = typeof StepTypeSchema.Type;

const AskRowSchema = Schema.Struct({
  id: Schema.String,
  orgId: Schema.String,
  orgSlug: Schema.String,
  reason: Schema.String,
  createdAt: Schema.Finite,
  cancelledAt: Schema.NullOr(Schema.Finite),
  makerId: Schema.String,
  makerName: Schema.String,
  makerPublicKey: Schema.String,
  makerEndorsement: Schema.NullOr(Schema.String),
});
type AskRow = typeof AskRowSchema.Type;

const StepRowSchema = Schema.Struct({
  askId: Schema.String,
  position: Schema.Finite,
  type: StepTypeSchema,
  reason: Schema.NullOr(Schema.String),
  status: Schema.Literals(['pending', 'approved', 'applied', 'rejected', 'cancelled', 'expired']),
  note: Schema.NullOr(Schema.String),
  keyId: Schema.NullOr(Schema.String),
  keyEnd: Schema.NullOr(Schema.Literals(['after', 'never', 'keep'])),
  lifetime: Schema.NullOr(Schema.Finite),
  command: Schema.NullOr(Schema.String),
  resolvedAt: Schema.NullOr(Schema.Finite),
  keyName: Schema.NullOr(Schema.String),
  keyPublicKey: Schema.NullOr(Schema.String),
  keyIntent: Schema.NullOr(Schema.Literals(['service-account', 'agent'])),
  keyVoucherOwner: Schema.NullOr(Schema.String),
  keyExpiresAt: Schema.NullOr(Schema.Finite),
  isKeyRevoked: Schema.Finite,
});
export type StepRow = typeof StepRowSchema.Type;

const ItemRowSchema = Schema.Struct({
  askId: Schema.String,
  stepPosition: Schema.Finite,
  position: Schema.Finite,
  op: Schema.Literals([
    'create',
    'delete',
    'restore',
    'read',
    'give-back',
    'set',
    'paste',
    'generate',
    'rollback',
    'copy',
    'move',
  ]),
  environmentId: Schema.String,
  /** The item's own: the name a `create` gives the environment. */
  itemEnvironmentName: Schema.NullOr(Schema.String),
  itemEnvironmentSealedName: Schema.NullOr(Schema.String),
  secretName: Schema.NullOr(Schema.String),
  /** The item's own: a new value's name, sealed. */
  itemSecretSealedName: Schema.NullOr(Schema.String),
  sealedHint: Schema.NullOr(Schema.String),
  version: Schema.NullOr(Schema.Finite),
  proposedValue: Schema.NullOr(Schema.String),
  itemStatus: Schema.NullOr(Schema.Literals(['approved', 'skipped'])),
  itemNote: Schema.NullOr(Schema.String),
  /** The environment as it is now, when the ask's org has one with this id. */
  hasEnvironment: Schema.Finite,
  environmentName: Schema.NullOr(Schema.String),
  environmentSealedName: Schema.NullOr(Schema.String),
  isEnvironmentDeleted: Schema.NullOr(Schema.Finite),
  keyVersion: Schema.NullOr(Schema.Finite),
  /** The secret as it is now. */
  hasSecret: Schema.Finite,
  secretSealedName: Schema.NullOr(Schema.String),
  currentVersion: Schema.NullOr(Schema.Finite),
  latestVersion: Schema.NullOr(Schema.Finite),
  /** For a `rollback`: whether the version it names is still kept. */
  hasVersion: Schema.Finite,
  /** For `copy` and `move`: the source slot and whether overwriting a live destination is required. */
  sourceEnvironmentId: Schema.NullOr(Schema.String),
  sourceSecretName: Schema.NullOr(Schema.String),
  itemSourceSecretSealedName: Schema.NullOr(Schema.String),
  overwrite: Schema.NullOr(Schema.Finite),
  /** The source environment as it is now, when the ask's org has one with this id. */
  hasSourceEnvironment: Schema.Finite,
  sourceEnvironmentName: Schema.NullOr(Schema.String),
  sourceEnvironmentSealedName: Schema.NullOr(Schema.String),
  isSourceEnvironmentDeleted: Schema.NullOr(Schema.Finite),
  /** The source secret as it is now. */
  hasSourceSecret: Schema.Finite,
  sourceCurrentVersion: Schema.NullOr(Schema.Finite),
});
export type ItemRow = typeof ItemRowSchema.Type;

const HoldingRowSchema = Schema.Struct({
  credentialId: Schema.String,
  environmentId: Schema.String,
  orgId: Schema.String,
  orgSlug: Schema.String,
  environmentName: Schema.String,
  environmentSealedName: Schema.NullOr(Schema.String),
});

const QuerySchema = Schema.Struct({
  accountId: Schema.String,
  id: Schema.NullOr(Schema.String),
  /** The CLI login that made it; null for the owner, who sees every one in their orgs. */
  makerId: Schema.NullOr(Schema.String),
  orgId: Schema.NullOr(Schema.String),
  isPendingOnly: Schema.Boolean,
  /** An ask made at or before this has expired, whatever its steps' rows still say. */
  expiredBy: Schema.Finite,
});
type Query = typeof QuerySchema.Type;

/** What an item needs of its environment for its step to be approved. */
type Need = 'none' | 'live' | 'binned' | 'present';

const NEEDS: Record<StepType, Partial<Record<ItemRow['op'], Need>>> = {
  // A `create` needs its name free, which approving checks: a taken name is an error, not a block.
  environments: { create: 'none', delete: 'live', restore: 'binned' },
  access: { read: 'live' },
  // A key gives back what it holds; an environment removed for good leaves nothing to name.
  change: { read: 'live', 'give-back': 'present' },
  secrets: {
    set: 'live',
    paste: 'live',
    generate: 'live',
    delete: 'live',
    restore: 'live',
    rollback: 'live',
    copy: 'live',
    move: 'live',
  },
};

/** Whether the secret an item names is as the item needs it, its environment being live. */
const isSecretReady = (item: ItemRow) => {
  if (item.op === 'delete') return item.hasSecret === 1 && item.currentVersion !== null;
  if (item.op === 'restore') return item.hasSecret === 1 && item.currentVersion === null;
  if (item.op === 'rollback') return item.hasVersion === 1;
  return true;
};

const environmentState = (item: ItemRow) => {
  if (item.hasEnvironment === 0) return 'gone';
  return item.isEnvironmentDeleted === 1 ? 'binned' : 'live';
};

const sourceEnvironmentState = (item: ItemRow) => {
  if (item.hasSourceEnvironment === 0) return 'gone';
  return item.isSourceEnvironmentDeleted === 1 ? 'binned' : 'live';
};

/** An ask as the store holds it, for the methods that answer one. */
export type LoadedAsk = {
  readonly ask: Ask;
  readonly steps: ReadonlyArray<StepRow>;
  readonly items: ReadonlyArray<ItemRow>;
};

export const askRows = (sql: D1Client.D1Client) => {
  const matching = ({ accountId, id, makerId, orgId, isPendingOnly, expiredBy }: Query) =>
    sql`p.org_id IN (${orgsOf(sql, accountId)})
      AND (${id} IS NULL OR p.id = ${id})
      AND (${makerId} IS NULL OR p.credential_id = ${makerId})
      AND (${orgId} IS NULL OR p.org_id = ${orgId})
      AND (${isPendingOnly ? 1 : 0} = 0
        OR (p.cancelled_at IS NULL AND p.created_at > ${expiredBy}
          AND EXISTS (SELECT 1 FROM ask_step s WHERE s.ask_id = p.id AND s.status = 'pending')))`;

  const asks = SqlSchema.findAll({
    Request: QuerySchema,
    Result: AskRowSchema,
    execute: query =>
      sql`SELECT p.id, p.org_id, o.slug AS org_slug, p.reason, p.created_at, p.cancelled_at,
            m.id AS maker_id, m.name AS maker_name, m.public_key AS maker_public_key,
            m.endorsement AS maker_endorsement
          FROM ask p
          JOIN organization o ON o.id = p.org_id
          JOIN credential m ON m.id = p.credential_id
          WHERE ${matching(query)}
          ORDER BY p.created_at`,
  });

  const steps = SqlSchema.findAll({
    Request: QuerySchema,
    Result: StepRowSchema,
    execute: query =>
      sql`SELECT s.ask_id, s.position, s.type, s.reason, s.status, s.note, s.key_id, s.key_end,
            s.lifetime, s.command, s.resolved_at, k.name AS key_name,
            k.public_key AS key_public_key, k.intent AS key_intent, k.key_voucher_owner,
            k.expires_at AS key_expires_at, k.revoked_at IS NOT NULL AS is_key_revoked
          FROM ask_step s
          JOIN ask p ON p.id = s.ask_id
          LEFT JOIN credential k ON k.id = s.key_id
          WHERE ${matching(query)}
          ORDER BY p.created_at, s.position`,
  });

  // An environment of another org reads as one that is not there: an ask reaches its own org only.
  const items = SqlSchema.findAll({
    Request: QuerySchema,
    Result: ItemRowSchema,
    execute: query =>
      sql`SELECT i.ask_id, i.step_position, i.position, i.op, i.environment_id,
            i.environment_name AS item_environment_name,
            i.environment_sealed_name AS item_environment_sealed_name, i.secret_name,
            i.secret_sealed_name AS item_secret_sealed_name, i.sealed_hint, i.version, i.proposed_value,
            i.status AS item_status, i.note AS item_note,
            e.id IS NOT NULL AS has_environment, e.name AS environment_name,
            e.sealed_name AS environment_sealed_name, e.deleted_at IS NOT NULL AS is_environment_deleted,
            e.key_version, sc.name IS NOT NULL AS has_secret, sc.sealed_name AS secret_sealed_name,
            sc.current_version, sc.latest_version,
            i.op = 'rollback' AND EXISTS (SELECT 1 FROM secret_version v
              WHERE v.environment_id = e.id AND v.name = i.secret_name AND v.version = i.version)
              AS has_version,
            i.source_environment_id, i.source_secret_name,
            i.source_secret_sealed_name AS item_source_secret_sealed_name, i.overwrite,
            se.id IS NOT NULL AS has_source_environment, se.name AS source_environment_name,
            se.sealed_name AS source_environment_sealed_name,
            se.deleted_at IS NOT NULL AS is_source_environment_deleted,
            ssc.name IS NOT NULL AS has_source_secret, ssc.current_version AS source_current_version
          FROM ask_item i
          JOIN ask p ON p.id = i.ask_id
          LEFT JOIN environment e ON e.id = i.environment_id AND e.org_id = p.org_id
          LEFT JOIN secret sc ON sc.environment_id = e.id AND sc.name = i.secret_name
          LEFT JOIN environment se ON se.id = i.source_environment_id AND se.org_id = p.org_id
          LEFT JOIN secret ssc ON ssc.environment_id = se.id AND ssc.name = i.source_secret_name
          WHERE ${matching(query)}
          ORDER BY p.created_at, i.step_position, i.position`,
  });

  /** What the keys `ids` (a JSON array) hold now, on live environments of the person's orgs. */
  const holdings = SqlSchema.findAll({
    Request: Schema.Struct({ accountId: Schema.String, ids: Schema.String }),
    Result: HoldingRowSchema,
    execute: ({ accountId, ids }) =>
      sql`SELECT g.credential_id, g.environment_id, e.org_id, o.slug AS org_slug,
            e.name AS environment_name, e.sealed_name AS environment_sealed_name
          FROM environment_grant g
          JOIN environment e ON e.id = g.environment_id
          JOIN organization o ON o.id = e.org_id
          WHERE g.credential_id IN (SELECT value FROM json_each(${ids}))
            AND e.deleted_at IS NULL AND e.org_id IN (${orgsOf(sql, accountId)})
          ORDER BY o.slug, e.name`,
  });

  const toAsk = ({
    actor,
    row,
    stepRows,
    itemRows,
    held,
    now,
  }: {
    readonly actor: ActorIdentity;
    readonly row: AskRow;
    readonly stepRows: ReadonlyArray<StepRow>;
    readonly itemRows: ReadonlyArray<ItemRow>;
    readonly held: ReadonlyArray<typeof HoldingRowSchema.Type>;
    readonly now: number;
  }): Ask => {
    const isOwner = actor._tag === 'Owner';
    const isMaker = actor._tag === 'Credential' && actor.credentialId === row.makerId;
    const expiresAt = row.createdAt + ASK_WAIT_MS;
    const hasExpired = now >= expiresAt;
    const statusOf = (step: StepRow): StepStatus =>
      step.status === 'pending' && hasExpired ? 'expired' : step.status;
    const statuses = new Map(stepRows.map(step => [step.position, statusOf(step)]));

    /** The names a `create` of this ask gives an environment that has no row yet. */
    const created = new Map(
      itemRows
        .filter(item => item.op === 'create')
        .map(item => [
          item.environmentId,
          { name: item.itemEnvironmentName, sealedName: item.itemEnvironmentSealedName },
        ]),
    );
    const environmentOf = (item: ItemRow) => {
      const names =
        item.op === 'create' || item.hasEnvironment === 0
          ? (created.get(item.environmentId) ?? { name: null, sealedName: null })
          : { name: item.environmentName, sealedName: item.environmentSealedName };
      return {
        environmentId: item.environmentId,
        environmentName: names.name,
        environmentSealedName: names.sealedName,
      };
    };

    const pendingBringers = (
      stepPosition: number,
      environmentId: string,
      canCreate: boolean,
    ): ReadonlyArray<number> => [
      ...new Set(
        itemRows
          .filter(
            bringer =>
              bringer.stepPosition < stepPosition &&
              bringer.environmentId === environmentId &&
              bringer.secretName === null &&
              statuses.get(bringer.stepPosition) === 'pending' &&
              ((canCreate && bringer.op === 'create') ||
                (bringer.op === 'restore' && environmentState(bringer) === 'binned')),
          )
          .map(bringer => bringer.stepPosition),
      ),
    ];

    const itemBlockers = (step: StepRow, item: ItemRow) => {
      if (statusOf(step) !== 'pending') return { waitsFor: [], isUnavailable: false };
      const need = NEEDS[step.type][item.op] ?? 'none';
      if (need === 'none') return { waitsFor: [], isUnavailable: false };
      if (item.op === 'copy' || item.op === 'move') {
        if (item.sourceEnvironmentId === null || item.overwrite === null) {
          return { waitsFor: [], isUnavailable: true };
        }
        // A binned environment retains its secrets' `current_version`, so checking the source
        // secret works even while the source environment waits on a `restore` step.
        if (item.hasSourceSecret === 0 || item.sourceCurrentVersion === null) {
          return { waitsFor: [], isUnavailable: true };
        }
        const isDestLive =
          item.hasEnvironment === 1 && item.hasSecret === 1 && item.currentVersion !== null;
        if ((item.overwrite === 1) !== isDestLive) {
          return { waitsFor: [], isUnavailable: true };
        }
        const destState = environmentState(item);
        const destWaits =
          destState === 'live' ? [] : pendingBringers(step.position, item.environmentId, true);
        if (destState !== 'live' && destWaits.length === 0) {
          return { waitsFor: [], isUnavailable: true };
        }
        const sourceState = sourceEnvironmentState(item);
        if (sourceState === 'gone') {
          return { waitsFor: [], isUnavailable: true };
        }
        // Only a `restore` brings back an environment with an existing secret; a `create` is empty.
        const sourceWaits =
          sourceState === 'live'
            ? []
            : pendingBringers(step.position, item.sourceEnvironmentId, false);
        if (sourceState !== 'live' && sourceWaits.length === 0) {
          return { waitsFor: [], isUnavailable: true };
        }
        return {
          waitsFor: [...new Set([...destWaits, ...sourceWaits])].toSorted(
            (one, other) => one - other,
          ),
          isUnavailable: false,
        };
      }
      const state = environmentState(item);
      if (need === 'binned') return { waitsFor: [], isUnavailable: state !== 'binned' };
      if (need === 'present') return { waitsFor: [], isUnavailable: state === 'gone' };
      if (state === 'live') {
        return { waitsFor: [], isUnavailable: step.type === 'secrets' && !isSecretReady(item) };
      }
      const pending = pendingBringers(step.position, item.environmentId, true).toSorted(
        (one, other) => one - other,
      );
      return pending.length > 0
        ? { waitsFor: pending, isUnavailable: false }
        : { waitsFor: [], isUnavailable: true };
    };

    const blockers = (
      step: StepRow,
      own: ReadonlyArray<ItemRow>,
      itemStates: ReadonlyMap<
        number,
        { readonly waitsFor: ReadonlyArray<number>; readonly isUnavailable: boolean }
      >,
    ) => {
      if (statusOf(step) !== 'pending') return { waitsFor: [], canOnlyReject: false };
      const isKeyGone =
        step.keyId !== null &&
        (step.isKeyRevoked === 1 ||
          (step.type === 'change' && step.keyExpiresAt !== null && step.keyExpiresAt <= now));
      const states = own.map(
        item => itemStates.get(item.position) ?? { waitsFor: [], isUnavailable: false },
      );
      const waitsFor = [
        ...new Set(states.filter(state => !state.isUnavailable).flatMap(state => state.waitsFor)),
      ].toSorted((one, other) => one - other);
      const areAllUnavailable =
        own.length > 0 &&
        states.every(state => state.isUnavailable) &&
        (step.type !== 'change' || step.keyEnd === 'keep');
      return {
        waitsFor,
        canOnlyReject: isKeyGone || areAllUnavailable,
      };
    };

    const toStep = (step: StepRow): AskStep => {
      const status = statusOf(step);
      const own = itemRows.filter(item => item.stepPosition === step.position);
      const itemStates = new Map(own.map(item => [item.position, itemBlockers(step, item)]));
      const itemMeta = (item: ItemRow) => ({
        item: item.position,
        isSkipped: item.itemStatus === 'skipped',
        note: isOwner || isMaker ? item.itemNote : null,
        ...(itemStates.get(item.position) ?? { waitsFor: [], isUnavailable: false }),
      });
      const common = {
        index: step.position,
        reason: step.reason,
        status,
        note: isOwner || isMaker ? step.note : null,
        resolvedAt: step.status === 'pending' && hasExpired ? expiresAt : step.resolvedAt,
        ...blockers(step, own, itemStates),
      };
      const keyOf = () => {
        // The table holds a key for an `access` or `change` step, and the key's row with it.
        if (step.keyId === null || step.keyName === null || step.keyPublicKey === null) {
          throw new Error(`ask ${step.askId} step ${step.position} has no key`);
        }
        return {
          id: step.keyId,
          name: step.keyName,
          publicKey: step.keyPublicKey,
          // Sealed to the account key: only the owner's browser opens it, and only it needs to.
          keyVoucher: isOwner ? step.keyVoucherOwner : null,
        };
      };
      const lifetimeOf = () => {
        if (step.lifetime === null) {
          throw new Error(`ask ${step.askId} step ${step.position} ends with no lifetime`);
        }
        return step.lifetime;
      };
      const ofOp = (op: ItemRow['op']) =>
        own
          .filter(item => item.op === op)
          .map(item => ({ ...environmentOf(item), ...itemMeta(item) }));
      switch (step.type) {
        case 'environments':
          return {
            type: 'environments',
            ...common,
            items: own.flatMap(item =>
              item.op === 'create' || item.op === 'delete' || item.op === 'restore'
                ? [{ op: item.op, ...environmentOf(item), ...itemMeta(item) }]
                : [],
            ),
          };
        case 'access':
          return {
            type: 'access',
            ...common,
            key: { ...keyOf(), expiresAt: status === 'approved' ? step.keyExpiresAt : null },
            command: step.command,
            end: step.keyEnd === 'after' ? lifetimeOf() : 'never',
            read: ofOp('read'),
          };
        case 'change':
          return {
            type: 'change',
            ...common,
            key: { ...keyOf(), intent: step.keyIntent, expiresAt: step.keyExpiresAt },
            holds: held
              .filter(holding => holding.credentialId === step.keyId)
              .map(({ credentialId: _, ...holding }): typeof CredentialGrantSchema.Type => holding),
            end: step.keyEnd === 'after' ? lifetimeOf() : (step.keyEnd ?? 'keep'),
            read: ofOp('read'),
            giveBack: ofOp('give-back'),
          };
        case 'secrets':
          return {
            type: 'secrets',
            ...common,
            items: own.map(item => secretItem(status, item, itemMeta(item))),
          };
      }
    };

    const secretItem = (
      status: StepStatus,
      item: ItemRow,
      meta: {
        readonly item: number;
        readonly isSkipped: boolean;
        readonly note: string | null;
        readonly waitsFor: ReadonlyArray<number>;
        readonly isUnavailable: boolean;
      },
    ) => {
      if (item.secretName === null) {
        throw new Error(`ask ${item.askId} item ${item.position} names no secret`);
      }
      const slot = {
        ...environmentOf(item),
        name: item.secretName,
        sealedName:
          item.op === 'set' ||
          item.op === 'paste' ||
          item.op === 'generate' ||
          item.op === 'copy' ||
          item.op === 'move'
            ? item.itemSecretSealedName
            : item.secretSealedName,
      };
      // Null while the environment does not exist: no slot to seal for yet.
      const next =
        item.hasEnvironment === 1
          ? { nextVersion: (item.latestVersion ?? 0) + 1, keyVersion: item.keyVersion }
          : { nextVersion: null, keyVersion: null };
      switch (item.op) {
        case 'set':
          return {
            op: item.op,
            ...slot,
            ...next,
            ...meta,
            value: isOwner && status === 'pending' ? item.proposedValue : null,
          };
        case 'paste':
          return {
            op: item.op,
            ...slot,
            ...next,
            ...meta,
            sealedHint: isOwner && status === 'pending' ? item.sealedHint : null,
          };
        case 'generate':
          return { op: item.op, ...slot, ...next, ...meta };
        case 'copy':
        case 'move': {
          if (
            item.sourceEnvironmentId === null ||
            item.sourceSecretName === null ||
            item.overwrite === null
          ) {
            throw new Error(`ask ${item.askId} item ${item.position} has no copy/move source`);
          }
          const sourceNames =
            item.hasSourceEnvironment === 1
              ? { name: item.sourceEnvironmentName, sealedName: item.sourceEnvironmentSealedName }
              : (created.get(item.sourceEnvironmentId) ?? { name: null, sealedName: null });
          return {
            op: item.op,
            ...slot,
            ...next,
            ...meta,
            sourceEnvironmentId: item.sourceEnvironmentId,
            sourceEnvironmentName: sourceNames.name,
            sourceEnvironmentSealedName: sourceNames.sealedName,
            sourceName: item.sourceSecretName,
            sourceSealedName: item.itemSourceSecretSealedName,
            sourceCurrentVersion:
              item.hasSourceEnvironment === 1 && item.isSourceEnvironmentDeleted === 0
                ? item.sourceCurrentVersion
                : null,
            overwrite: item.overwrite === 1,
          };
        }
        case 'delete':
        case 'restore':
          return { op: item.op, ...slot, ...meta };
        case 'rollback':
          if (item.version === null) {
            throw new Error(`ask ${item.askId} item ${item.position} rolls back to no version`);
          }
          return { op: item.op, ...slot, ...meta, version: item.version };
        default:
          throw new Error(`ask ${item.askId}: a secrets step holds a ${item.op} item`);
      }
    };

    return {
      id: row.id,
      org: { id: row.orgId, slug: row.orgSlug },
      reason: row.reason,
      maker: {
        id: row.makerId,
        name: row.makerName,
        publicKey: row.makerPublicKey,
        endorsement: isOwner ? row.makerEndorsement : null,
      },
      createdAt: row.createdAt,
      expiresAt,
      cancelledAt: row.cancelledAt,
      steps: stepRows.map(toStep),
    };
  };

  /** Asks as they stand now, with the rows they were read from. */
  const load = Effect.fnUntraced(function* (
    actor: ActorIdentity,
    filter: Omit<Query, 'accountId' | 'expiredBy' | 'makerId'>,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const query = {
      ...filter,
      accountId: actor.accountId,
      // A CLI login sees the asks it made, and the owner every one in their orgs.
      makerId: actor._tag === 'Credential' ? actor.credentialId : null,
      expiredBy: now - ASK_WAIT_MS,
    };
    const [askList, stepList, itemList] = yield* Effect.all(
      [asks(query), steps(query), items(query)],
      { concurrency: 3 },
    ).pipe(Effect.orDie);
    const keyIds = stepList.flatMap(step =>
      step.type === 'change' && step.keyId !== null ? [step.keyId] : [],
    );
    const held =
      keyIds.length === 0
        ? []
        : yield* holdings({ accountId: actor.accountId, ids: JSON.stringify(keyIds) }).pipe(
            Effect.orDie,
          );
    return askList.map((row): LoadedAsk => {
      const stepRows = stepList.filter(step => step.askId === row.id);
      const itemRows = itemList.filter(item => item.askId === row.id);
      return {
        ask: toAsk({ actor, row, stepRows, itemRows, held, now }),
        steps: stepRows,
        items: itemRows,
      };
    });
  });

  /** An ask the caller may see: the owner any in their orgs, a CLI login those it made. */
  const visible = Effect.fnUntraced(function* (actor: ActorIdentity, id: string) {
    const notFound = new NotFoundError({ message: 'No ask of yours has this id.' });
    if (actor._tag === 'Credential' && !isLogin(actor)) return yield* notFound;
    const [found] = yield* load(actor, { id, orgId: null, isPendingOnly: false });
    if (found === undefined) return yield* notFound;
    return found;
  });

  const list = Effect.fnUntraced(function* (actor: ActorIdentity, orgId: string | null) {
    if (actor._tag === 'Credential' && !isLogin(actor)) return [];
    const found = yield* load(actor, { id: null, orgId, isPendingOnly: true });
    return found.map(({ ask }) => ask);
  });

  return { visible, list };
};
