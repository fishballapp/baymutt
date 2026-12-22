import type { AskStep } from '@baymutt/api';
import { describe, expect, it } from 'vitest';
import {
  approveLabel,
  type Blocked,
  canSkipStepItems,
  decidedWord,
  effectiveWaits,
  isAllSkipped,
  isValueItem,
  nextFocus,
  statusWord,
} from './asks.ts';

const environments = (
  ops: ReadonlyArray<'create' | 'delete' | 'restore'>,
  {
    status = 'pending',
    skipped = [],
  }: { readonly status?: AskStep['status']; readonly skipped?: ReadonlyArray<number> } = {},
) =>
  ({
    type: 'environments',
    status,
    items: ops.map((op, at) => ({
      op,
      item: at,
      environmentId: `e${at}`,
      isSkipped: skipped.includes(at),
      note: null,
      waitsFor: [],
      isUnavailable: false,
    })),
  }) as never as AskStep;

const secrets = (
  items: ReadonlyArray<{
    readonly op?:
      | 'set'
      | 'paste'
      | 'generate'
      | 'delete'
      | 'restore'
      | 'rollback'
      | 'copy'
      | 'move';
    readonly environmentId: string;
    readonly isSkipped?: boolean;
    readonly isUnavailable?: boolean;
    readonly waitsFor?: ReadonlyArray<number>;
  }>,
  status: AskStep['status'] = 'pending',
) =>
  ({
    type: 'secrets',
    status,
    items: items.map((entry, at) => ({
      op: entry.op ?? 'generate',
      item: at,
      environmentId: entry.environmentId,
      isSkipped: entry.isSkipped ?? false,
      note: null,
      waitsFor: entry.waitsFor ?? [],
      isUnavailable: entry.isUnavailable ?? false,
    })),
  }) as never as AskStep;

describe('isValueItem', () => {
  it('includes copy and move alongside set, paste and generate', () => {
    for (const op of ['set', 'paste', 'generate', 'copy', 'move']) {
      expect(isValueItem({ op })).toBe(true);
    }
    for (const op of ['delete', 'restore', 'rollback']) {
      expect(isValueItem({ op })).toBe(false);
    }
  });
});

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
    expect(approveLabel(secrets([{ environmentId: 'a' }, { environmentId: 'b' }]))).toEqual({
      label: 'Approve 2 secret changes',
      working: 'Sealing…',
      isDanger: false,
    });
    expect(approveLabel(secrets([{ op: 'delete', environmentId: 'a' }]))).toEqual({
      label: 'Approve secret change',
      working: 'Approving…',
      isDanger: false,
    });
  });

  it('recomputes kept count, working verb, danger, and falls back when every item is skipped', () => {
    expect(approveLabel(environments(['create', 'create']), new Set([1]))).toEqual({
      label: 'Create 1 of 2 environments',
      working: 'Creating…',
      isDanger: false,
    });
    expect(approveLabel(environments(['create', 'delete']), new Set([1]))).toEqual({
      label: 'Approve 1 of 2 environment changes',
      working: 'Creating…',
      isDanger: false,
    });
    expect(approveLabel(environments(['create', 'delete']), new Set([0]))).toEqual({
      label: 'Approve 1 of 2 environment changes',
      working: 'Deleting…',
      isDanger: true,
    });
    expect(approveLabel(environments(['create', 'create']), new Set([0, 1]))).toEqual({
      label: 'Create 2 environments',
      working: 'Creating…',
      isDanger: false,
    });
    expect(approveLabel(environments(['create', 'restore', 'delete']), new Set([2]))).toEqual({
      label: 'Approve 2 of 3 environment changes',
      working: 'Approving…',
      isDanger: false,
    });
    expect(
      approveLabel(
        secrets([
          { op: 'paste', environmentId: 'a' },
          { op: 'delete', environmentId: 'a' },
        ]),
        new Set([0]),
      ),
    ).toEqual({
      label: 'Approve 1 of 2 secret changes',
      working: 'Approving…',
      isDanger: false,
    });
    expect(
      approveLabel(
        secrets([
          { op: 'paste', environmentId: 'a' },
          { op: 'generate', environmentId: 'a' },
        ]),
        new Set([0, 1]),
      ),
    ).toEqual({
      label: 'Approve 2 secret changes',
      working: 'Sealing…',
      isDanger: false,
    });
    expect(
      approveLabel(
        secrets([
          { op: 'paste', environmentId: 'a' },
          { op: 'generate', environmentId: 'a' },
        ]),
        new Set([0]),
      ),
    ).toEqual({
      label: 'Approve 1 of 2 secret changes',
      working: 'Sealing…',
      isDanger: false,
    });
    expect(approveLabel(secrets([{ op: 'copy', environmentId: 'a' }]))).toEqual({
      label: 'Approve secret change',
      working: 'Sealing…',
      isDanger: false,
    });
    expect(
      approveLabel(
        secrets([
          { op: 'move', environmentId: 'a' },
          { op: 'delete', environmentId: 'a' },
        ]),
        new Set([0]),
      ),
    ).toEqual({
      label: 'Approve 1 of 2 secret changes',
      working: 'Approving…',
      isDanger: false,
    });
    expect(
      approveLabel(
        secrets([
          { op: 'move', environmentId: 'a' },
          { op: 'delete', environmentId: 'a' },
        ]),
        new Set([1]),
      ),
    ).toEqual({
      label: 'Approve 1 of 2 secret changes',
      working: 'Sealing…',
      isDanger: false,
    });
  });
});

describe('statusWord and decidedWord', () => {
  it('keeps mixed environment steps as Approved and appends skipped count in outlines', () => {
    const partialMixed = environments(['create', 'delete'], { status: 'approved', skipped: [1] });
    expect(statusWord(partialMixed)).toBe('Approved');
    expect(decidedWord(partialMixed)).toBe('approved · 1 skipped');

    const partialCreate = environments(['create', 'create'], { status: 'approved', skipped: [1] });
    expect(statusWord(partialCreate)).toBe('Created');
    expect(decidedWord(partialCreate)).toBe('created · 1 skipped');

    const fullCreate = environments(['create', 'create'], { status: 'approved' });
    expect(decidedWord(fullCreate)).toBe('created');

    const partialSecrets = secrets(
      [
        { environmentId: 'a', isSkipped: false },
        { environmentId: 'a', isSkipped: true },
        { environmentId: 'b', isSkipped: true },
      ],
      'approved',
    );
    expect(decidedWord(partialSecrets)).toBe('approved · 2 skipped');

    const rejected = environments(['create', 'delete'], { status: 'rejected', skipped: [1] });
    expect(decidedWord(rejected)).toBe('rejected');
  });
});

describe('partial-skip helpers', () => {
  it('unblocks waits when waiting items are skipped', () => {
    const step = secrets([
      { environmentId: 'a', waitsFor: [0] },
      { environmentId: 'b', waitsFor: [] },
    ]);
    expect(effectiveWaits(step, new Set())).toEqual([0]);
    expect(effectiveWaits(step, new Set([0]))).toEqual([]);

    const copyMoveStep = secrets([
      { op: 'copy', environmentId: 'dest', waitsFor: [0] },
      { op: 'move', environmentId: 'dest', waitsFor: [] },
    ]);
    expect(effectiveWaits(copyMoveStep, new Set())).toEqual([0]);
    expect(effectiveWaits(copyMoveStep, new Set([0]))).toEqual([]);
    expect(canSkipStepItems(copyMoveStep, { isBlocked: false, end: null })).toBe(true);
    expect(isAllSkipped(copyMoveStep, new Set([0, 1]), null)).toBe(true);
  });

  it('allows skipping a single change item only when its end changes', () => {
    const singleChange = {
      type: 'change',
      status: 'pending',
      read: [{ item: 0, isSkipped: false, note: null, waitsFor: [], isUnavailable: false }],
      giveBack: [],
    } as never as AskStep;
    expect(canSkipStepItems(singleChange, { isBlocked: false, end: 'as-it-is' })).toBe(false);
    expect(canSkipStepItems(singleChange, { isBlocked: false, end: '1h' })).toBe(true);
    expect(isAllSkipped(singleChange, new Set([0]), 'as-it-is')).toBe(true);
    expect(isAllSkipped(singleChange, new Set([0]), '1h')).toBe(false);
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
