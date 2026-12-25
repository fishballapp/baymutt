// The column of a decision page under its bar, as a decision, while loading, or as an outcome.
import { useRouterState } from '@tanstack/react-router';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import {
  AUTO_CLOSE_SECONDS,
  type AutoClosePhase,
  canAutoCloseWindow,
  startAutoClose,
} from '../../lib/auto-close.ts';
import { Button } from '../ui/button.tsx';
import { Skeleton } from '../ui/list.tsx';

/**
 * `main.decide`: the one column of a decision page, under its bar. `isOutcome` is the column an
 * answered, missing or spent decision leaves: `main.decide.outcome`.
 */
export const DecisionColumn = ({
  isOutcome = false,
  children,
}: {
  readonly isOutcome?: boolean;
  readonly children: ReactNode;
}) => <main className={isOutcome ? 'decide outcome' : 'decide'}>{children}</main>;

/** A decision page while what it decides is on its way: four skeleton rows under the bar. */
export const DecisionLoading = () => (
  <DecisionColumn>
    <Skeleton rows={4} />
  </DecisionColumn>
);

/**
 * An outcome's way back, with an optional 10-second auto-close for tabs opened straight to this
 * decision page. Navigating away cancels the timer; "Keep tab open" cancels it in place.
 */
export const OutcomeActions = ({
  action,
  shouldAutoClose = false,
}: {
  readonly action?: ReactNode;
  readonly shouldAutoClose?: boolean;
}) => {
  const { currentHref, isNavigating } = useRouterState({
    select: ({ location, status }) => ({
      currentHref: location.href,
      isNavigating: status === 'pending',
    }),
  });
  const [initialHref] = useState(currentHref);
  const [initialWindowHref] = useState(() => window.location.href);
  const [isKeptOpen, setKeptOpen] = useState(false);
  const isSamePage = currentHref === initialHref && !isNavigating;
  const isActive = shouldAutoClose && !isKeptOpen && isSamePage && canAutoCloseWindow();
  const [phase, setPhase] = useState<AutoClosePhase>(() =>
    isActive ? { kind: 'counting', secondsLeft: AUTO_CLOSE_SECONDS } : { kind: 'idle' },
  );
  const [announcement, setAnnouncement] = useState('');
  const actionsRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isActive) {
      setPhase({ kind: 'idle' });
      return;
    }
    setAnnouncement(`Closing this tab in ${AUTO_CLOSE_SECONDS} seconds.`);
    return startAutoClose({
      close: () => {
        if (window.location.href === initialWindowHref) window.close();
      },
      onPhase: nextPhase => {
        setPhase(nextPhase);
        if (nextPhase.kind === 'idle') setAnnouncement('');
      },
    });
  }, [isActive, initialWindowHref]);

  const isCounting = phase.kind !== 'idle';

  return (
    <>
      {(action !== undefined || isCounting) && (
        <div className="outcome-acts" ref={actionsRef}>
          {action}
          {isCounting && (
            <Button
              kind="quiet"
              onClick={() => {
                setKeptOpen(true);
                setAnnouncement('This tab will stay open.');
                actionsRef.current?.querySelector<HTMLElement>('a, button')?.focus();
              }}
            >
              Keep tab open
            </Button>
          )}
        </div>
      )}
      {isCounting && (
        <p className="then">
          {phase.kind === 'closing' ? (
            'Closing this tab…'
          ) : (
            <>
              Closing this tab in <span className="num">{phase.secondsLeft}</span>{' '}
              {phase.secondsLeft === 1 ? 'second' : 'seconds'}.
            </>
          )}
        </p>
      )}
      <span role="status" className="visually-hidden">
        {announcement}
      </span>
    </>
  );
};

/**
 * An outcome in the column's place: its heading, one sentence (`danger` for a failure, `warn` for
 * a link that cannot be used), and at most one way back, a `buttonClass({ size: 'lg' })` link.
 */
export const Outcome = ({
  title,
  tone,
  action,
  shouldAutoClose = false,
  children,
}: {
  readonly title: string;
  readonly tone?: 'danger' | 'warn';
  readonly action?: ReactNode;
  readonly shouldAutoClose?: boolean;
  readonly children: ReactNode;
}) => (
  <DecisionColumn isOutcome>
    <h1>{title}</h1>
    <p className={tone}>{children}</p>
    <OutcomeActions action={action} shouldAutoClose={shouldAutoClose} />
  </DecisionColumn>
);
