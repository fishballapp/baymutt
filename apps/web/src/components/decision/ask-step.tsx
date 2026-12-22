// What one step of an ask names, in `.grants`, and the sentences around its answer: what approving
// makes, what stays after, and why it waits or is blocked. The page (pages/ask.tsx)
// composes these around the step's answer.

import { Field as BaseField } from '@base-ui/react/field';
import type { Ask } from '@baymutt/api';
import { MAX_NOTE_BYTES } from '@baymutt/keys';
import { EyeIcon, EyeSlashIcon, XIcon } from '@phosphor-icons/react';
import { cn } from 'cn';
import { Fragment, type ReactNode } from 'react';
import {
  type Blocked,
  effectiveWaits,
  isValueItem,
  stepItems,
  stepsWords,
  stepTitle,
} from '../../lib/asks.ts';
import {
  addressOf,
  NAME_NOT_OPENED,
  type OpenedAsk,
  type OpenedAskStep,
  type OpenedSecretItem,
} from '../../lib/data.ts';
import { bytes, expiryWords } from '../../lib/format.ts';
import { Button } from '../ui/button.tsx';
import { TextArea, TextField } from '../ui/field.tsx';
import { IconButton } from '../ui/icon-button.tsx';
import { RelativeTime } from '../ui/page.tsx';
import { useSecretValue } from '../ui/secret-value.tsx';
import { Address, Code, SealedName } from '../ui/text.tsx';

type Step<T extends OpenedAskStep['type']> = Extract<OpenedAskStep, { readonly type: T }>;

const utf8Bytes = (text: string) => new TextEncoder().encode(text).length;

/** Who asks, and for what when the ask is one step: the ask's first line, and an Asks row's. */
export const AskWords = ({ ask }: { readonly ask: OpenedAsk | Ask }) => {
  const maker = <b>{ask.maker.name}</b>;
  const [only] = ask.steps;
  if (ask.steps.length > 1 || only === undefined) {
    return (
      <>
        {maker} asks you to decide {ask.steps.length} steps
      </>
    );
  }
  if (only.type === 'access') {
    return (
      <>
        {maker} asks for a new key, <b>{only.key.name}</b>
      </>
    );
  }
  if (only.type === 'change') {
    return (
      <>
        {only.key.intent === 'service-account' ? (
          <>
            {maker} asks to change the service account <b>{only.key.name}</b>
          </>
        ) : (
          <>
            {maker} asks to change the agent key <b>{only.key.name}</b>
          </>
        )}
      </>
    );
  }
  const title = stepTitle(only);
  return (
    <>
      {maker} asks to {title.charAt(0).toLowerCase()}
      {title.slice(1)}
    </>
  );
};

/** Every step of the ask that creates or restores each environment, in order, by environment id. */
export const makersOf = (
  ask: OpenedAsk,
): ReadonlyMap<string, ReadonlyArray<Step<'environments'>>> => {
  const byEnvironment = new Map<string, Array<Step<'environments'>>>();
  for (const step of ask.steps) {
    if (step.type !== 'environments') continue;
    for (const item of step.items) {
      if (item.op === 'delete') continue;
      const list = byEnvironment.get(item.environmentId);
      if (list === undefined) {
        byEnvironment.set(item.environmentId, [step]);
      } else {
        list.push(step);
      }
    }
  }
  return byEnvironment;
};

/** The earlier `environments` step most relevant to `environmentId` on `step`. */
const makerFor = (
  makers: ReadonlyMap<string, ReadonlyArray<Step<'environments'>>>,
  step: OpenedAskStep,
  environmentId: string,
  waitsFor: ReadonlyArray<number> = [],
): Step<'environments'> | undefined => {
  const earlier = (makers.get(environmentId) ?? []).filter(maker => maker.index < step.index);
  if (earlier.length === 0) return undefined;
  const waited = earlier.find(maker => waitsFor.includes(maker.index));
  if (waited !== undefined) return waited;
  return earlier.at(-1);
};

/**
 * What an environment a step names says beside it, by the earlier step that makes it: "step 1
 * creates it" while that waits, "step 1 skipped it" or "step 1 was rejected" once it will not
 * exist. Nothing otherwise.
 */
const madeBy = (
  makers: ReadonlyMap<string, ReadonlyArray<Step<'environments'>>>,
  step: OpenedAskStep,
  environmentId: string,
  waitsFor: ReadonlyArray<number> = [],
): string | null => {
  const maker = makerFor(makers, step, environmentId, waitsFor);
  if (maker === undefined) return null;
  const which = stepsWords([maker.index]);
  const makerItem = maker.items.find(item => item.environmentId === environmentId);
  if (maker.status === 'pending') {
    if (makerItem?.isUnavailable) return null;
    return makerItem?.op === 'restore' ? `${which} restores it` : `${which} creates it`;
  }
  if (maker.status === 'approved') {
    return makerItem?.isSkipped ? `${which} skipped it` : null;
  }
  const lost = LOST[maker.status];
  return lost === null ? null : lost(which);
};

/** How an earlier step that makes an environment went, when it will not exist. */
const LOST = {
  pending: null,
  approved: null,
  applied: null,
  rejected: (which: string) => `${which} was rejected`,
  expired: (which: string) => `${which} expired`,
  cancelled: (which: string) => `${which} was withdrawn`,
} as const satisfies Record<OpenedAskStep['status'], ((which: string) => string) | null>;

/** A step being answered: pasted values, user-skipped items and reasons, and item actions. */
export type Answering = {
  readonly pasted: ReadonlyMap<number, string>;
  readonly onPaste: (item: number, value: string) => void;
  /** User-skipped items by `item` index, mapped to their optional reason. */
  readonly skipped: ReadonlyMap<number, string>;
  readonly onSkip: (item: number) => void;
  readonly onUnskip: (item: number) => void;
  readonly onReason: (item: number, reason: string) => void;
  /** The item the user just clicked Skip on, to focus its reason input once. */
  readonly justSkippedItem: number | null;
  readonly canSkip: boolean;
  /** It is blocked: nothing is pasted or skipped. */
  readonly isBlocked: boolean;
  readonly isBusy: boolean;
};

type Named = { readonly environmentId: string; readonly openedEnvironmentName: string | null };

type SkippableItem = {
  readonly item: number;
  readonly isSkipped: boolean;
  readonly note: string | null;
  readonly isUnavailable: boolean;
};

const SkipButton = ({
  name,
  disabled,
  onClick,
}: {
  readonly name: string;
  readonly disabled: boolean;
  readonly onClick: () => void;
}) => (
  <IconButton
    label={`Skip ${name}`}
    tooltip="Skip"
    icon={<XIcon aria-hidden="true" className="gl" />}
    disabled={disabled}
    onClick={onClick}
  />
);

const itemSaidOf = (
  item: { readonly item: number; readonly note: string | null },
  makerName: string,
  sentItemNotes: ReadonlyMap<number, string> | undefined,
): string | null => {
  const sent = sentItemNotes?.get(item.item);
  if (sent !== undefined && sent !== '') return `Your reason: “${sent}”`;
  if (item.note !== null) return `You left a reason for ${makerName}.`;
  return null;
};

/** A pending item the owner clicked Skip on: crossed out, Undo, and an optional reason field. */
const SkippedPendingLine = ({
  nameNode,
  accessibleName,
  makerName,
  itemIndex,
  answer,
}: {
  readonly nameNode: ReactNode;
  readonly accessibleName: string;
  readonly makerName: string;
  readonly itemIndex: number;
  readonly answer: Answering;
}) => {
  const reason = answer.skipped.get(itemIndex) ?? '';
  const reasonBytes = utf8Bytes(reason);
  return (
    <li className="field is-skipped">
      <span className="line">
        <span className="item-name">
          {nameNode}
          <span className="visually-hidden"> (skipped)</span>
        </span>
        <Button
          kind="quiet"
          aria-label={`Undo skipping ${accessibleName}`}
          disabled={answer.isBusy}
          onClick={() => answer.onUnskip(itemIndex)}
        >
          Undo
        </Button>
      </span>
      <TextField
        className="item-reason"
        label={
          <>
            Reason (optional)
            <span className="visually-hidden"> for skipping {accessibleName}</span>
          </>
        }
        value={reason}
        onValueChange={(value: string) => answer.onReason(itemIndex, value)}
        disabled={answer.isBusy}
        autoFocus={answer.justSkippedItem === itemIndex}
        hint={`Sealed in your browser to ${makerName}; baymutt cannot read it.`}
        error={
          reasonBytes > MAX_NOTE_BYTES
            ? `The reason can be at most ${MAX_NOTE_BYTES.toLocaleString('en')} bytes; this is ${reasonBytes.toLocaleString('en')} bytes.`
            : null
        }
      />
    </li>
  );
};

/** A held environment on a `change` step: informational only, never skippable. */
const HeldEnvironmentLine = ({
  orgSlug,
  item,
}: {
  readonly orgSlug: string;
  readonly item: Named;
}) => (
  <li>
    <Address orgSlug={orgSlug} name={item.openedEnvironmentName} />
  </li>
);

/** One environment item on `environments`, `access`, or `change` (`read` / `giveBack`). */
const EnvironmentLine = ({
  orgSlug,
  makerName,
  item,
  detail,
  unavailableDetail,
  answer,
  sentItemNotes,
}: {
  readonly orgSlug: string;
  readonly makerName: string;
  readonly item: Named & SkippableItem;
  readonly detail: string | null;
  readonly unavailableDetail: string;
  readonly answer: Answering | null;
  readonly sentItemNotes: ReadonlyMap<number, string> | undefined;
}) => {
  const addressNode = <Address orgSlug={orgSlug} name={item.openedEnvironmentName} />;
  const accessibleName = addressOf({ orgSlug, name: item.openedEnvironmentName });
  if (answer === null) {
    const said = itemSaidOf(item, makerName, sentItemNotes);
    if (said !== null) {
      return (
        <li className={cn('field', item.isSkipped && 'is-skipped')}>
          <span className="line">
            <span className={cn(item.isSkipped && 'item-name')}>
              {addressNode}
              {item.isSkipped && <span className="visually-hidden"> (skipped)</span>}
            </span>
            {detail !== null && <span className="muted">{detail}</span>}
          </span>
          <p className="item-said">{said}</p>
        </li>
      );
    }
    if (item.isSkipped) {
      return (
        <li className="is-skipped">
          <span className="item-name">
            {addressNode}
            <span className="visually-hidden"> (skipped)</span>
          </span>
          {detail !== null && <span className="muted">{detail}</span>}
        </li>
      );
    }
    return (
      <li>
        {addressNode}
        {detail !== null && <span className="muted">{detail}</span>}
      </li>
    );
  }
  if (!answer.isBlocked && item.isUnavailable) {
    return (
      <li className="is-skipped">
        <span className="item-name">
          {addressNode}
          {unavailableDetail !== 'unavailable' && (
            <span className="visually-hidden"> (unavailable)</span>
          )}
        </span>
        <span className="muted">{unavailableDetail}</span>
      </li>
    );
  }
  if (!answer.isBlocked && answer.skipped.has(item.item)) {
    return (
      <SkippedPendingLine
        nameNode={addressNode}
        accessibleName={accessibleName}
        makerName={makerName}
        itemIndex={item.item}
        answer={answer}
      />
    );
  }
  if (answer.canSkip && !answer.isBlocked && !item.isUnavailable) {
    return (
      <li>
        {addressNode}
        <span className="line-end">
          {detail !== null && <span className="muted">{detail}</span>}
          <SkipButton
            name={accessibleName}
            disabled={answer.isBusy}
            onClick={() => answer.onSkip(item.item)}
          />
        </span>
      </li>
    );
  }
  return (
    <li>
      {addressNode}
      {detail !== null && <span className="muted">{detail}</span>}
    </li>
  );
};

/** A value the agent proposes: masked with its size and Reveal, or revealed on a line of its own. */
const ProposedLine = ({
  name,
  value,
  skipButton,
}: {
  readonly name: string | null;
  readonly value: string;
  readonly skipButton: ReactNode;
}) => {
  const label = name ?? 'secret';
  const state = useSecretValue({ name: label, version: 0, open: () => Promise.resolve(value) });
  const size = <span>{bytes(utf8Bytes(value))}</span>;
  if (state.shown.kind === 'revealed') {
    return (
      <li className="field">
        <span className="line">
          <SealedName name={name} />
          <span className="line-value muted">
            {size}
            <IconButton
              label={`Hide proposed value for ${label}`}
              tooltip="Hide"
              icon={<EyeSlashIcon aria-hidden="true" className="gl" />}
              onClick={state.hide}
            />
            {skipButton}
          </span>
        </span>
        <span className="secret-value">
          <span className="value">{state.shown.value}</span>
        </span>
      </li>
    );
  }
  return (
    <li>
      <SealedName name={name} />
      <span className="line-value muted">
        <span className="mask" role="img" aria-label="Value hidden">
          ••••••••••
        </span>
        {size}
        <IconButton
          label={`Reveal proposed value for ${label}`}
          tooltip="Reveal"
          icon={<EyeIcon aria-hidden="true" className="gl" />}
          onClick={state.reveal}
        />
        {skipButton}
      </span>
    </li>
  );
};

/** What happens to a secret that is not given a value here. */
const OP_WORDS = {
  generate: 'generate a value',
  delete: 'delete',
  restore: 'restore',
} as const;

/** What a value of an answered step was to be, where the step no longer shows it or a field. */
const DECIDED_WORDS = {
  set: 'proposed value',
  paste: 'paste a value',
} as const;

const secretOpWord = (item: OpenedSecretItem): string => {
  if (item.op === 'set' || item.op === 'paste') return DECIDED_WORDS[item.op];
  if (item.op === 'rollback') return `roll back to version ${item.version}`;
  if (item.op === 'copy' || item.op === 'move') {
    return item.overwrite ? `${item.op}, overwrites existing` : item.op;
  }
  return OP_WORDS[item.op];
};

const SecretLine = ({
  orgSlug,
  item,
  makerName,
  environmentSaid,
  sourceEnvironmentSaid,
  answer,
  sentItemNotes,
}: {
  readonly orgSlug: string;
  readonly item: OpenedSecretItem;
  readonly makerName: string;
  readonly environmentSaid: string | null;
  readonly sourceEnvironmentSaid: string | null;
  readonly answer: Answering | null;
  readonly sentItemNotes: ReadonlyMap<number, string> | undefined;
}) => {
  const detail = secretOpWord(item);
  const accessibleName = item.openedName ?? NAME_NOT_OPENED;
  const sourceLine = (() => {
    if (item.op !== 'copy' && item.op !== 'move') return null;
    const isSameName = item.openedSourceName !== null && item.openedSourceName === item.openedName;
    const sourceNote =
      sourceEnvironmentSaid !== null && item.sourceEnvironmentId !== item.environmentId
        ? `, ${sourceEnvironmentSaid}`
        : null;
    return (
      <p className="hint">
        from{' '}
        {!isSameName && (
          <>
            <SealedName name={item.openedSourceName} /> in{' '}
          </>
        )}
        <Address orgSlug={orgSlug} name={item.openedSourceEnvironmentName} />
        {sourceNote}
      </p>
    );
  })();
  if (answer === null) {
    const said = itemSaidOf(item, makerName, sentItemNotes);
    if (said !== null || sourceLine !== null) {
      return (
        <li className={cn('field', item.isSkipped && 'is-skipped')}>
          <span className="line">
            <span className={cn(item.isSkipped && 'item-name')}>
              <SealedName name={item.openedName} />
              {item.isSkipped && <span className="visually-hidden"> (skipped)</span>}
            </span>
            <span className="muted">{detail}</span>
          </span>
          {sourceLine}
          {said !== null && <p className="item-said">{said}</p>}
        </li>
      );
    }
    if (item.isSkipped) {
      return (
        <li className="is-skipped">
          <span className="item-name">
            <SealedName name={item.openedName} />
            <span className="visually-hidden"> (skipped)</span>
          </span>
          <span className="muted">{detail}</span>
        </li>
      );
    }
    return (
      <li>
        <SealedName name={item.openedName} />
        <span className="muted">{detail}</span>
      </li>
    );
  }
  if (!answer.isBlocked && item.isUnavailable) {
    const hasEnvironmentReason = environmentSaid !== null || sourceEnvironmentSaid !== null;
    const unavailableText = hasEnvironmentReason ? detail : 'unavailable';
    if (sourceLine !== null) {
      return (
        <li className="field is-skipped">
          <span className="line">
            <span className="item-name">
              <SealedName name={item.openedName} />
              {unavailableText !== 'unavailable' && (
                <span className="visually-hidden"> (unavailable)</span>
              )}
            </span>
            <span className="muted">{unavailableText}</span>
          </span>
          {sourceLine}
        </li>
      );
    }
    return (
      <li className="is-skipped">
        <span className="item-name">
          <SealedName name={item.openedName} />
          {unavailableText !== 'unavailable' && (
            <span className="visually-hidden"> (unavailable)</span>
          )}
        </span>
        <span className="muted">{unavailableText}</span>
      </li>
    );
  }
  if (!answer.isBlocked && answer.skipped.has(item.item)) {
    return (
      <SkippedPendingLine
        nameNode={<SealedName name={item.openedName} />}
        accessibleName={accessibleName}
        makerName={makerName}
        itemIndex={item.item}
        answer={answer}
      />
    );
  }
  const skipButton =
    answer.canSkip && !answer.isBlocked && !item.isUnavailable ? (
      <SkipButton
        name={accessibleName}
        disabled={answer.isBusy}
        onClick={() => answer.onSkip(item.item)}
      />
    ) : null;
  if (item.op === 'set') {
    if (item.proposed === null) {
      return (
        <li>
          <SealedName name={item.openedName} />
          <span className="warn">Proposed value could not be verified</span>
        </li>
      );
    }
    return <ProposedLine name={item.openedName} value={item.proposed} skipButton={skipButton} />;
  }
  if (item.op === 'paste') {
    const hint = (() => {
      if (item.openedHint !== null) return `Where to find it: ${item.openedHint}`;
      if (item.sealedHint === null) return undefined;
      return <span className="warn">Where to find it could not be verified</span>;
    })();
    return (
      <BaseField.Root render={<li />} className="field">
        <div className="line">
          <BaseField.Label>
            <SealedName name={item.openedName} />
          </BaseField.Label>
          <span className="line-end">
            <span className="muted">paste a value</span>
            {skipButton}
          </span>
        </div>
        <TextArea
          rows={1}
          value={answer.pasted.get(item.item) ?? ''}
          onValueChange={value => answer.onPaste(item.item, value)}
          disabled={answer.isBlocked || answer.isBusy}
        />
        {hint !== undefined && (
          <BaseField.Description className="hint">{hint}</BaseField.Description>
        )}
      </BaseField.Root>
    );
  }
  if (sourceLine !== null) {
    const opBadge =
      (item.op === 'copy' || item.op === 'move') && item.overwrite ? (
        <span>
          <span className="muted">{item.op}, </span>
          <span className="warn">overwrites existing</span>
        </span>
      ) : (
        <span className="muted">{detail}</span>
      );
    return (
      <li className="field">
        <span className="line">
          <SealedName name={item.openedName} />
          {skipButton !== null ? (
            <span className="line-end">
              {opBadge}
              {skipButton}
            </span>
          ) : (
            opBadge
          )}
        </span>
        {sourceLine}
      </li>
    );
  }
  if (skipButton !== null) {
    return (
      <li>
        <SealedName name={item.openedName} />
        <span className="line-end">
          <span className="muted">{detail}</span>
          {skipButton}
        </span>
      </li>
    );
  }
  return (
    <li>
      <SealedName name={item.openedName} />
      <span className="muted">{detail}</span>
    </li>
  );
};

/** What an environments step does to each environment, when its items do different things. */
const ENVIRONMENT_OP_WORDS = {
  create: 'create',
  delete: 'delete',
  restore: 'restore',
} as const;

/**
 * `.grants` for one step: the environments it names, under the headings its type has, each with
 * what an earlier step does to it; for secrets, each secret under its environment, with a value
 * to see, to paste, or what happens to it.
 */
export const StepGrants = ({
  ask,
  step,
  makers,
  answer,
  sentItemNotes,
  isOnly,
}: {
  readonly ask: OpenedAsk;
  readonly step: OpenedAskStep;
  readonly makers: ReadonlyMap<string, ReadonlyArray<Step<'environments'>>>;
  /** Null for a step already answered: its values show as what they were to be. */
  readonly answer: Answering | null;
  /** Per-item reasons sent from this page for this step, by item index. */
  readonly sentItemNotes?: ReadonlyMap<number, string>;
  /** The ask's only step, which reads as a decision of its own: a key's reads as "read" lines. */
  readonly isOnly: boolean;
}) => {
  const orgSlug = ask.org.slug;
  const makerName = ask.maker.name;
  const mark = (environmentId: string, waitsFor: ReadonlyArray<number> = []) =>
    madeBy(makers, step, environmentId, waitsFor);
  if (step.type === 'environments') {
    const isMixed = new Set(step.items.map(({ op }) => op)).size > 1;
    return (
      <div className="grants">
        <ul>
          {step.items.map(item => (
            <EnvironmentLine
              key={item.environmentId}
              orgSlug={orgSlug}
              makerName={makerName}
              item={item}
              detail={isMixed ? ENVIRONMENT_OP_WORDS[item.op] : null}
              unavailableDetail={mark(item.environmentId) ?? 'unavailable'}
              answer={answer}
              sentItemNotes={sentItemNotes}
            />
          ))}
        </ul>
      </div>
    );
  }
  if (step.type === 'access') {
    return (
      <div className="grants">
        {!isOnly && <h3>Read</h3>}
        <ul>
          {step.read.map(item => {
            const said = mark(item.environmentId, item.waitsFor);
            return (
              <EnvironmentLine
                key={item.environmentId}
                orgSlug={orgSlug}
                makerName={makerName}
                item={item}
                detail={isOnly ? 'read' : said}
                unavailableDetail={said ?? 'unavailable'}
                answer={answer}
                sentItemNotes={sentItemNotes}
              />
            );
          })}
        </ul>
      </div>
    );
  }
  if (step.type === 'change') {
    return (
      <div className="grants">
        <h3>Already reads</h3>
        <ul>
          {step.holds.length === 0 ? (
            <li className="muted">No environments</li>
          ) : (
            step.holds.map(held => (
              <HeldEnvironmentLine key={held.environmentId} orgSlug={orgSlug} item={held} />
            ))
          )}
        </ul>
        {step.read.length > 0 && (
          <>
            <h3>Add read access</h3>
            <ul>
              {step.read.map(item => {
                const said = mark(item.environmentId, item.waitsFor);
                return (
                  <EnvironmentLine
                    key={item.environmentId}
                    orgSlug={orgSlug}
                    makerName={makerName}
                    item={item}
                    detail={said}
                    unavailableDetail={said ?? 'unavailable'}
                    answer={answer}
                    sentItemNotes={sentItemNotes}
                  />
                );
              })}
            </ul>
          </>
        )}
        {step.giveBack.length > 0 && (
          <>
            <h3>Give back access</h3>
            <ul>
              {step.giveBack.map(item => (
                <EnvironmentLine
                  key={item.environmentId}
                  orgSlug={orgSlug}
                  makerName={makerName}
                  item={item}
                  detail={null}
                  unavailableDetail="unavailable"
                  answer={answer}
                  sentItemNotes={sentItemNotes}
                />
              ))}
            </ul>
          </>
        )}
      </div>
    );
  }
  const groups = Map.groupBy(step.items, item => item.environmentId);
  return (
    <div className="grants">
      {[...groups].map(([environmentId, items]) => {
        const [first] = items;
        if (first === undefined) return null;
        const said = mark(environmentId, first.waitsFor);
        return (
          <Fragment key={environmentId}>
            <h3>
              <Address orgSlug={orgSlug} name={first.openedEnvironmentName} />
              {said !== null && <span className="muted"> {said}</span>}
            </h3>
            <ul>
              {items.map(item => (
                <SecretLine
                  key={item.name}
                  orgSlug={orgSlug}
                  item={item}
                  makerName={makerName}
                  environmentSaid={said}
                  sourceEnvironmentSaid={
                    item.op === 'copy' || item.op === 'move'
                      ? mark(item.sourceEnvironmentId, item.waitsFor)
                      : null
                  }
                  answer={answer}
                  sentItemNotes={sentItemNotes}
                />
              ))}
            </ul>
          </Fragment>
        );
      })}
    </div>
  );
};

/** `.makes`: what approving makes or does, computed over kept items. */
export const makesOf = (
  step: OpenedAskStep,
  makerName: string,
  skippedItems: ReadonlySet<number>,
): ReactNode => {
  if (step.type === 'access') {
    if (step.command === null) {
      return <>The new key will be given to {makerName}. It can only read.</>;
    }
    return (
      <>
        The new service account key can only read. Once approved, it is piped into{' '}
        <Code>{step.command}</Code>; it is never shown or kept in a file.
      </>
    );
  }
  if (step.type === 'change') {
    return 'The key will have the access shown when you approve this step.';
  }
  if (step.type === 'secrets') {
    const kept = step.items.filter(({ item }) => !skippedItems.has(item));
    const moveCount = kept.filter(item => item.op === 'move').length;
    return (
      [
        kept.some(isValueItem) && 'Values are sealed in your browser. baymutt cannot read them.',
        moveCount > 0 &&
          (moveCount === 1
            ? 'The moved original goes to the bin for 30 days.'
            : 'Moved originals go to the bin for 30 days.'),
      ]
        .filter(Boolean)
        .join(' ') || null
    );
  }
  const kept = step.items.filter(({ item }) => !skippedItems.has(item));
  const createCount = kept.filter(item => item.op === 'create').length;
  const deleteCount = kept.filter(item => item.op === 'delete').length;
  return (
    [
      createCount > 0 &&
        (createCount === 1
          ? 'The environment is created as soon as you approve.'
          : 'The environments are created as soon as you approve.'),
      deleteCount > 0 &&
        (deleteCount === 1
          ? 'The environment goes to the bin for 30 days.'
          : 'Deleted environments go to the bin for 30 days.'),
    ]
      .filter(Boolean)
      .join(' ') || null
  );
};

/** `.then` once the step can be approved: what stays after it. */
export const thenOf = (
  step: OpenedAskStep,
  {
    isNever,
    givesBackAll,
    skippedItems,
  }: {
    readonly isNever: boolean;
    readonly givesBackAll: boolean;
    readonly skippedItems: ReadonlySet<number>;
  },
): string | null => {
  const never = isNever ? ' This key never expires.' : '';
  const skippedTotal = stepItems(step).filter(({ item }) => skippedItems.has(item)).length;
  const skippedPrefix =
    skippedTotal > 0
      ? `${skippedTotal} ${skippedTotal === 1 ? 'environment' : 'environments'} skipped. `
      : '';
  if (step.type === 'access') {
    const keptCount = step.read.filter(({ item }) => !skippedItems.has(item)).length;
    const target = (() => {
      if (skippedTotal > 0) {
        return keptCount === 1 ? 'the remaining environment' : 'the remaining environments';
      }
      return keptCount === 1 ? 'this environment' : 'these environments';
    })();
    return `${skippedPrefix}The key can read ${target} until it ends. A value already read cannot be unread.${never}`;
  }
  if (step.type !== 'change') return null;
  const keptRead = step.read.filter(({ item }) => !skippedItems.has(item));
  return [
    skippedPrefix,
    keptRead.length > 0
      ? `The key can read the added ${keptRead.length === 1 ? 'environment' : 'environments'} until it ends.`
      : 'The key gains no new access.',
    givesBackAll && ' It will have no environments.',
    never,
    ' Rejecting leaves the key exactly as it is.',
  ]
    .filter(Boolean)
    .join('');
};

/** "the value is pasted", "both values are pasted", "all 3 values are pasted". */
const pastedWords = (count: number) => {
  if (count === 1) return 'the value is pasted';
  if (count === 2) return 'both values are pasted';
  return `all ${count} values are pasted`;
};

/**
 * Why Approve is closed while the step waits: for the earlier step that makes what its kept items
 * name, then for the kept values still to paste. Null when nothing holds it.
 */
export const waitsOf = ({
  ask,
  step,
  makers,
  pasted,
  skippedItems,
}: {
  readonly ask: OpenedAsk;
  readonly step: OpenedAskStep;
  readonly makers: ReadonlyMap<string, ReadonlyArray<Step<'environments'>>>;
  readonly pasted: ReadonlyMap<number, string>;
  readonly skippedItems: ReadonlySet<number>;
}): ReactNode => {
  const keptPastes =
    step.type === 'secrets'
      ? step.items.filter(entry => entry.op === 'paste' && !skippedItems.has(entry.item))
      : [];
  const pastes = keptPastes.length;
  const isMissingPaste = keptPastes.some(entry => (pasted.get(entry.item) ?? '') === '');
  const waits = effectiveWaits(step, skippedItems);
  if (waits.length === 0 && !isMissingPaste) return null;
  if (waits.length === 0) return `You can approve when ${pastedWords(pastes)}.`;
  const which = stepsWords(waits);
  if (isMissingPaste) {
    return waits.length === 1
      ? `You can approve when ${which} is approved and ${pastedWords(pastes)}.`
      : `You can approve when ${which} are approved and ${pastedWords(pastes)}.`;
  }
  const [waited] = waits;
  const keptEnvironments = namesOf(step, skippedItems);
  const made = [...makers]
    .flatMap(([environmentId, list]) =>
      list
        .filter(maker => waits.length === 1 && maker.index === waited)
        .map(maker => ({
          environmentId,
          name: maker.items.find(item => item.environmentId === environmentId)
            ?.openedEnvironmentName,
          op: maker.items.find(item => item.environmentId === environmentId)?.op,
        })),
    )
    .filter(({ environmentId }) => keptEnvironments.includes(environmentId));
  const [only] = made;
  if (made.length !== 1 || only === undefined || only.name === undefined) {
    return waits.length === 1
      ? `You can approve when ${which} is approved.`
      : `You can approve when ${which} are approved.`;
  }
  const address = <Address orgSlug={ask.org.slug} name={only.name} />;
  return only.op === 'restore' ? (
    <>
      You can approve when {which} restores {address}.
    </>
  ) : (
    <>
      You can approve when {which} creates {address}.
    </>
  );
};

/** Every environment a step names, by id, optionally excluding skipped items. */
const namesOf = (
  step: OpenedAskStep,
  skippedItems: ReadonlySet<number> = new Set(),
): ReadonlyArray<string> => {
  if (step.type === 'access') {
    return step.read
      .filter(({ item }) => !skippedItems.has(item))
      .map(({ environmentId }) => environmentId);
  }
  if (step.type === 'change') {
    return [...step.read, ...step.giveBack]
      .filter(({ item }) => !skippedItems.has(item))
      .map(({ environmentId }) => environmentId);
  }
  if (step.type === 'secrets') {
    return step.items
      .filter(({ item }) => !skippedItems.has(item))
      .flatMap(entry =>
        entry.op === 'copy' || entry.op === 'move'
          ? [entry.environmentId, entry.sourceEnvironmentId]
          : [entry.environmentId],
      );
  }
  return step.items
    .filter(({ item }) => !skippedItems.has(item))
    .map(({ environmentId }) => environmentId);
};

/** `.warnline`: why a step is blocked. */
export const blockedWords = ({
  ask,
  step,
  makers,
  blocked,
}: {
  readonly ask: OpenedAsk;
  readonly step: OpenedAskStep;
  readonly makers: ReadonlyMap<string, ReadonlyArray<Step<'environments'>>>;
  readonly blocked: Exclude<Blocked, null>;
}): ReactNode => {
  if (blocked === 'unopened') {
    return 'A name could not be opened by your vault. This step can only be rejected.';
  }
  if (blocked === 'unverified') {
    return `Your vault could not verify that the proposed value came from ${ask.maker.name}. This step can only be rejected.`;
  }
  if (step.type === 'change' && step.key.expiresAt !== null && step.key.expiresAt <= Date.now()) {
    return `${step.key.name} has ended. This step can only be rejected.`;
  }
  const allItemsUnavailable = stepItems(step).every(({ isUnavailable }) => isUnavailable);
  const lost = allItemsUnavailable
    ? namesOf(step).flatMap(environmentId => {
        const maker = makerFor(makers, step, environmentId);
        if (maker === undefined) return [];
        const makerItem = maker.items.find(item => item.environmentId === environmentId);
        const reason = (() => {
          if (
            maker.status === 'rejected' ||
            maker.status === 'expired' ||
            maker.status === 'cancelled'
          ) {
            return maker.status;
          }
          if (maker.status === 'approved' && makerItem?.isSkipped) return 'skipped' as const;
          return null;
        })();
        if (reason === null) return [];
        return [{ maker, reason, name: makerItem?.openedEnvironmentName ?? null }];
      })[0]
    : undefined;
  if (lost !== undefined) {
    const n = lost.maker.index + 1;
    const address = <Address orgSlug={ask.org.slug} name={lost.name} />;
    if (lost.reason === 'skipped') {
      return (
        <>
          Step {n} skipped {address}, so it is unavailable. This step can only be rejected.
        </>
      );
    }
    if (lost.reason === 'rejected') {
      return (
        <>
          Step {n} was rejected, so {address} is unavailable. This step can only be rejected.
        </>
      );
    }
    if (lost.reason === 'expired') {
      return (
        <>
          Step {n} expired, so {address} is unavailable. This step can only be rejected.
        </>
      );
    }
    return (
      <>
        Step {n} was withdrawn, so {address} is unavailable. This step can only be rejected.
      </>
    );
  }
  return 'Something this step needs is no longer available. This step can only be rejected.';
};

/** When a key an approved step made or changed now ends, as the sentence after "Approved". */
export const KeyEnd = ({ expiresAt }: { readonly expiresAt: number | null }) =>
  expiresAt === null ? (
    'never expires'
  ) : (
    <RelativeTime at={expiresAt}>{() => expiryWords(expiresAt, Date.now())}</RelativeTime>
  );
