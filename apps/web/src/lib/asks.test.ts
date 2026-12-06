import type { AskStep } from '@baymutt/api';
import { describe, expect, it } from 'vitest';
import { approveLabel, type Blocked, nextFocus } from './asks.ts';

const environments = (ops: ReadonlyArray<'create' | 'delete' | 'restore'>) =>
  ({
    type: 'environments',
    items: ops.map((op, at) => ({ op, environmentId: `e${at}` })),
  }) as never as AskStep;

const secrets = (environmentIds: ReadonlyArray<string>) =>
  ({
    type: 'secrets',
    items: environmentIds.map(environmentId => ({ op: 'generate', environmentId })),
  }) as never as AskStep;

describe('approveLabel', () => {
  it('names the action, and a delete is danger', () => {
    expect(approveLabel(environments(['create']))).toEqual({
      label: 'Create environment',
      working: 'Creating…',
      isDanger: false,
    });
    expect(approveLabel(environments(['delete']))).toMatchObject({
      label: 'Delete environment',
      isDanger: true,
    });
    expect(approveLabel(environments(['create', 'delete']))).toEqual({
      label: 'Approve 2 environment changes',
      working: 'Approving…',
      isDanger: true,
    });
    expect(approveLabel(secrets(['a', 'b']))).toEqual({
      label: 'Approve 2 secret changes',
      working: 'Sealing…',
      isDanger: false,
    });
    expect(
      approveLabel({
        type: 'secrets',
        items: [{ op: 'delete', environmentId: 'a' }],
      } as never as AskStep),
    ).toEqual({
      label: 'Approve secret change',
      working: 'Approving…',
      isDanger: false,
    });
  });
});

describe('nextFocus', () => {
  type Step = AskStep & { readonly blocked?: Blocked };
  const step = (
    index: number,
    status: AskStep['status'],
    { waitsFor = [], blocked = null }: { waitsFor?: number[]; blocked?: Blocked } = {},
  ) => ({ index, status, waitsFor, blocked }) as never as Step;
  const blockedOf = (each: Step) => each.blocked ?? null;

  it('opens on the first step that can be answered', () => {
    const steps = [step(0, 'pending'), step(1, 'pending', { waitsFor: [0] })];
    expect(nextFocus(steps, blockedOf, -1)).toBe(0);
  });

  it('passes over a step that waits for an undecided one', () => {
    const steps = [step(0, 'pending'), step(1, 'pending', { waitsFor: [0] }), step(2, 'pending')];
    expect(nextFocus(steps, blockedOf, 0)).toBe(2);
  });

  it('counts a blocked step even while it still lists waitsFor', () => {
    const steps = [
      step(0, 'rejected'),
      step(1, 'pending', { waitsFor: [0], blocked: 'gone' }),
      step(2, 'pending'),
    ];
    expect(nextFocus(steps, blockedOf, 0)).toBe(1);
  });

  it('goes back to an earlier step left undecided, then to one that waits', () => {
    const steps = [step(0, 'pending'), step(1, 'approved'), step(2, 'rejected')];
    expect(nextFocus(steps, blockedOf, 2)).toBe(0);
    const waiting = [step(0, 'approved'), step(1, 'pending', { waitsFor: [5] })];
    expect(nextFocus(waiting, blockedOf, 0)).toBe(1);
  });

  it('is null once nothing waits', () => {
    expect(nextFocus([step(0, 'approved'), step(1, 'expired')], blockedOf, 1)).toBe(null);
  });
});
