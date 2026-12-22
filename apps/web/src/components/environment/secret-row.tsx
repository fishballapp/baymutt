// A secret as a row of its environment: its value in place, its Replace and Copy or move forms,
// and its History.

import { SecretNameSchema } from '@baymutt/api';
import { useAtom, useAtomSet, useAtomValue } from '@effect/atom-react';
import * as Atom from 'effect/reactivity/Atom';
import * as Schema from 'effect/Schema';
import { type AnimationEvent, useEffect, useLayoutEffect, useState } from 'react';
import {
  addressOf,
  copyOrMoveSecretAtom,
  environmentsAtom,
  type OpenedEnvironment,
  type OpenedSecret,
  removeSecretAtom,
  revealSecretAtom,
  rollbackSecretAtom,
  secretsAtom,
  versionsAtom,
  writeSecretAtom,
} from '../../lib/data.ts';
import { bytes } from '../../lib/format.ts';
import { clearsFailure, failureMessage, latest } from '../../lib/result.ts';
import { useOwner } from '../gate.tsx';
import { Button } from '../ui/button.tsx';
import { Confirm } from '../ui/dialog.tsx';
import { Checkbox, TextField } from '../ui/field.tsx';
import { ActionForm, useInlineForm } from '../ui/form.tsx';
import { Row, Status } from '../ui/list.tsx';
import { RowMenu } from '../ui/menu.tsx';
import { RelativeTime } from '../ui/page.tsx';
import { SecretValue, SecretValueActions, useSecretValue } from '../ui/secret-value.tsx';
import { Select } from '../ui/select.tsx';
import { Address, Code, SealedName } from '../ui/text.tsx';
import { ValueField } from './value-field.tsx';

const isSecretName = Schema.is(SecretNameSchema);

/**
 * Opens the current value in this browser, as a promise. Nothing keeps it here: the atom is reset
 * as soon as the value is handed over, and when the row leaves the page.
 */
const useOpenValue = ({
  environment,
  secret,
  openedName,
  version,
}: {
  readonly environment: OpenedEnvironment;
  readonly secret: OpenedSecret;
  readonly openedName: string;
  readonly version: number;
}) => {
  const owner = useOwner();
  const atom = revealSecretAtom(`${environment.id}/${secret.name}`);
  const run = useAtomSet(atom, { mode: 'promise' });
  // A plain setter for resets: in promise mode a reset would wait on a result that never comes.
  const forget = useAtomSet(atom);
  useEffect(() => () => forget(Atom.Reset), [forget]);
  return async () => {
    try {
      return await run({
        owner,
        environmentId: environment.id,
        name: secret.name,
        openedName,
        version,
      });
    } finally {
      forget(Atom.Reset);
    }
  };
};

/** Its versions, newest first, in a panel straight under its row. */
const History = ({
  environment,
  secret,
  onClose,
}: {
  readonly environment: OpenedEnvironment;
  readonly secret: OpenedSecret;
  readonly onClose: () => void;
}) => {
  const key = { environmentId: environment.id, name: secret.name };
  const result = useAtomValue(versionsAtom(key));
  const versions = latest(result);
  const [rolling, rollback] = useAtom(rollbackSecretAtom);
  const [making, setMaking] = useState<number | null>(null);
  const error = failureMessage(result) ?? failureMessage(rolling);
  return (
    <li className="panel-row">
      <div className="panel">
        {versions === null && error === null && (
          <p className="t-small muted">Loading its versions…</p>
        )}
        {versions !== null && (
          <ul className="versions">
            {versions.map(version => (
              <li key={version.version}>
                <b>v{version.version}</b>
                <span className="facts">
                  {bytes(version.size)}, {version.createdBy.name},{' '}
                  <RelativeTime at={version.createdAt} />
                </span>
                {version.isCurrent ? (
                  <span className="current">current</span>
                ) : (
                  <Button
                    kind="quiet"
                    isPending={rolling.waiting && making === version.version}
                    pendingLabel="Making it current…"
                    disabled={rolling.waiting}
                    onClick={() => {
                      setMaking(version.version);
                      rollback({ ...key, version: version.version });
                    }}
                  >
                    Make v{version.version} current
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
        {error !== null && (
          <p role="alert" className="row-error">
            {error}
          </p>
        )}
        <p className="panel-close">
          <Button kind="quiet" onClick={onClose}>
            Close
          </Button>
        </p>
      </div>
    </li>
  );
};

/** A new value for a secret, in a form straight under its row. */
const ReplaceForm = ({
  environment,
  name,
  onClose,
}: {
  readonly environment: OpenedEnvironment;
  readonly name: string;
  readonly onClose: () => void;
}) => {
  const owner = useOwner();
  const [writing, write] = useAtom(writeSecretAtom, { mode: 'promiseExit' });
  const forget = useAtomSet(writeSecretAtom);
  // One atom serves Add a secret and every Replace: another form's failure is not this one's.
  useLayoutEffect(() => {
    forget(Atom.Reset);
  }, [forget]);
  const clearing = clearsFailure(writing, forget);
  const [value, setValue] = useState('');
  return (
    <ActionForm
      placement="row"
      submitLabel="Seal and save"
      pendingLabel="Sealing…"
      isPending={writing.waiting}
      isSubmitDisabled={value === ''}
      onSubmit={async () => {
        const exit = await write({ owner, environment, name, value });
        if (exit._tag === 'Success') onClose();
      }}
      onCancel={onClose}
    >
      <ValueField
        label={`New value for ${name}`}
        failure={failureMessage(writing)}
        value={value}
        onValueChange={clearing(setValue)}
      />
    </ActionForm>
  );
};

/** Copies or moves a secret to another environment or name, in a form straight under its row. */
const CopyOrMoveForm = ({
  environment,
  secret,
  openedName,
  version,
  onClose,
}: {
  readonly environment: OpenedEnvironment;
  readonly secret: OpenedSecret;
  readonly openedName: string;
  readonly version: number;
  readonly onClose: () => void;
}) => {
  const owner = useOwner();
  const [saving, save] = useAtom(copyOrMoveSecretAtom, { mode: 'promiseExit' });
  const forget = useAtomSet(copyOrMoveSecretAtom);
  // One atom serves every row's Copy or move form: another row's failure is not this one's.
  useLayoutEffect(() => {
    forget(Atom.Reset);
  }, [forget]);
  const clearing = clearsFailure(saving, forget);
  const [mode, setMode] = useState<'copy' | 'move'>('copy');
  const [targetEnvId, setTargetEnvId] = useState(environment.id);
  const [targetName, setTargetName] = useState(openedName);
  const [isOverwriteConfirmed, setOverwriteConfirmed] = useState(false);
  const environmentsResult = useAtomValue(environmentsAtom(owner));
  const orgEnvironments = (() => {
    const loaded = latest(environmentsResult);
    if (loaded === null) return environment.openedName === null ? [] : [environment];
    return loaded
      .filter(env => env.orgId === environment.orgId && env.openedName !== null)
      .toSorted((a, b) =>
        addressOf({ orgSlug: a.orgSlug, name: a.openedName }).localeCompare(
          addressOf({ orgSlug: b.orgSlug, name: b.openedName }),
        ),
      );
  })();
  const targetEnv = orgEnvironments.find(env => env.id === targetEnvId);
  const targetSecretsResult = useAtomValue(secretsAtom(owner)(targetEnvId));
  const targetSecrets = latest(targetSecretsResult);
  const isSameSlot = targetEnvId === environment.id && targetName === openedName;
  const isValidName = isSecretName(targetName);
  const hasLiveTarget =
    !isSameSlot &&
    isValidName &&
    (targetSecrets?.some(
      existing => existing.currentVersion !== null && existing.openedName === targetName,
    ) ??
      false);
  const failure = failureMessage(saving) ?? failureMessage(targetSecretsResult);
  const isSubmitDisabled =
    !isValidName ||
    isSameSlot ||
    targetEnv === undefined ||
    targetSecrets === null ||
    (hasLiveTarget && !isOverwriteConfirmed);
  return (
    <ActionForm
      placement="row"
      label={`Copy or move ${openedName}`}
      submitLabel={mode === 'copy' ? 'Copy secret' : 'Move secret'}
      pendingLabel={mode === 'copy' ? 'Copying…' : 'Moving…'}
      isPending={saving.waiting}
      isSubmitDisabled={isSubmitDisabled}
      onSubmit={async () => {
        if (targetEnv === undefined) return;
        const exit = await save({
          owner,
          mode,
          sourceEnvironment: environment,
          sourceSecret: secret,
          sourceVersion: version,
          targetEnvironment: targetEnv,
          targetName,
          overwrite: hasLiveTarget && isOverwriteConfirmed,
        });
        if (exit._tag === 'Success') onClose();
      }}
      onCancel={onClose}
    >
      <Select<'copy' | 'move'>
        label="Action"
        labelPlacement="above"
        value={mode}
        onValueChange={clearing(setMode)}
        isDisabled={saving.waiting}
        hint={
          mode === 'copy' ? (
            <>
              Keeps <Code>{openedName}</Code> in{' '}
              <Address orgSlug={environment.orgSlug} name={environment.openedName} />.
            </>
          ) : (
            <>
              Sends <Code>{openedName}</Code> in{' '}
              <Address orgSlug={environment.orgSlug} name={environment.openedName} /> to the Bin for
              30 days.
            </>
          )
        }
        options={[
          { value: 'copy', label: 'Copy' },
          { value: 'move', label: 'Move' },
        ]}
      />
      <Select<string>
        label="Destination environment"
        labelPlacement="above"
        value={targetEnvId}
        onValueChange={nextEnvId => {
          setOverwriteConfirmed(false);
          clearing(setTargetEnvId)(nextEnvId);
        }}
        isDisabled={saving.waiting}
        options={orgEnvironments.map(env => ({
          value: env.id,
          label: addressOf({ orgSlug: env.orgSlug, name: env.openedName }),
        }))}
      />
      <TextField
        label="Destination name"
        isCode
        disabled={saving.waiting}
        error={
          targetName !== '' && !isValidName
            ? 'Letters, digits and underscores, not starting with a digit.'
            : null
        }
        hint={isSameSlot ? 'Choose another environment or enter a new name.' : undefined}
        failure={hasLiveTarget ? null : failure}
        value={targetName}
        onValueChange={nextName => {
          setOverwriteConfirmed(false);
          clearing(setTargetName)(nextName);
        }}
      />
      {hasLiveTarget && targetEnv !== undefined && (
        <>
          <Checkbox
            checked={isOverwriteConfirmed}
            disabled={saving.waiting}
            onCheckedChange={checked => clearing(setOverwriteConfirmed)(checked)}
            label={
              <>
                Overwrite existing <Code>{targetName}</Code> in{' '}
                <Address orgSlug={targetEnv.orgSlug} name={targetEnv.openedName} />
              </>
            }
          />
          {failure !== null && (
            <p role="alert" className="error">
              {failure}
            </p>
          )}
        </>
      )}
    </ActionForm>
  );
};

/**
 * One secret: its name, its value sealed or revealed in place with Reveal or Hide and Copy, when
 * its current version was written, and its `⋯` (Replace, Copy or move, History, Delete). A name
 * that does not open has no value, Replace or Copy or move.
 */
export const SecretRow = ({
  environment,
  secret,
  version,
  flash,
}: {
  readonly environment: OpenedEnvironment;
  readonly secret: OpenedSecret;
  /** Its current version: a deleted secret is in the Bin, not here. */
  readonly version: number;
  readonly flash: {
    readonly isJustWritten: boolean;
    readonly onAnimationEnd: (event: AnimationEvent) => void;
  };
  /** Its Replace or Copy or move form opens: the page head hides its primary while it is open. */
}) => {
  const { openedName } = secret;
  const replace = useInlineForm(`replace:${secret.name}`);
  const copyOrMove = useInlineForm(`copy-move:${secret.name}`);
  const history = useInlineForm(`history:${secret.name}`);
  const [removing, remove] = useAtom(removeSecretAtom, { mode: 'promiseExit' });
  // One atom serves every row: an earlier row's failure is not this dialog's.
  const forgetRemoving = useAtomSet(removeSecretAtom);
  const [isConfirming, setConfirming] = useState(false);
  const shownName = openedName ?? 'this secret';
  const canCopyOrMove = openedName !== null && environment.openedName !== null;
  // Never opened for a name that does not open: its row shows no value or actions.
  const value = useSecretValue({
    name: shownName,
    version,
    open: useOpenValue({ environment, secret, openedName: openedName ?? '', version }),
  });
  return (
    <>
      <Row variant="row-secret" {...flash} error={value.error}>
        <span className="name">
          {openedName === null ? <SealedName name={null} /> : openedName}
        </span>
        {openedName !== null && (
          <>
            <SecretValue state={value} />
            <SecretValueActions state={value} />
          </>
        )}
        <Status status={<RelativeTime at={secret.updatedAt} />} />
        <RowMenu
          label={[
            shownName,
            ': ',
            [
              ...(openedName === null ? [] : ['replace']),
              ...(canCopyOrMove ? ['copy or move'] : []),
              history.isOpen ? 'hide history' : 'history',
              'delete',
            ].join(', '),
          ].join('')}
          items={[
            ...(openedName === null ? [] : [{ label: 'Replace', onClick: replace.open }]),
            ...(canCopyOrMove ? [{ label: 'Copy or move', onClick: copyOrMove.open }] : []),
            history.isOpen
              ? { label: 'Hide history', onClick: history.close }
              : { label: 'History', onClick: history.open },
            { label: 'Delete', isDanger: true, onClick: () => setConfirming(true) },
          ]}
        />
      </Row>
      {replace.isOpen && openedName !== null && (
        <ReplaceForm environment={environment} name={openedName} onClose={replace.close} />
      )}
      {copyOrMove.isOpen && canCopyOrMove && (
        <CopyOrMoveForm
          environment={environment}
          secret={secret}
          openedName={openedName}
          version={version}
          onClose={copyOrMove.close}
        />
      )}
      {history.isOpen && (
        <History environment={environment} secret={secret} onClose={history.close} />
      )}
      <Confirm
        open={isConfirming}
        onOpenChange={setConfirming}
        onOpen={() => forgetRemoving(Atom.Reset)}
        title={`Delete ${shownName}?`}
        keepLabel="Keep it"
        confirmLabel="Delete secret"
        pendingLabel="Deleting…"
        isPending={removing.waiting}
        error={failureMessage(removing)}
        onConfirm={async () => {
          const exit = await remove({ environmentId: environment.id, name: secret.name });
          if (exit._tag === 'Success') setConfirming(false);
        }}
      >
        <p>
          Keys stop receiving it on their next load. It stays in the Bin for 30 days, where you can
          restore it.
        </p>
      </Confirm>
    </>
  );
};
