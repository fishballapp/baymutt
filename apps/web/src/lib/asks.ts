// What the ask page says about a step and where its focus goes, from the step alone: plain
// functions over the API's shapes, so a step reads the same in the outline, its heading, the
// Asks list and an outcome.
import type { AskStep, StepStatus } from '@baymutt/api';

type EnvironmentOp = Extract<AskStep, { type: 'environments' }>['items'][number]['op'];

/** Every skippable item of a step (never `holds` on a `change` step). */
export const stepItems = (
  step: AskStep,
): ReadonlyArray<{
  readonly item: number;
  readonly isSkipped: boolean;
  readonly note: string | null;
  readonly waitsFor: ReadonlyArray<number>;
  readonly isUnavailable: boolean;
}> => {
  if (step.type === 'access') return step.read;
  if (step.type === 'change') return [...step.read, ...step.giveBack];
  return step.items;
};

/** The one op every item in `items` has, or null when empty or mixed. */
const soleOpOf = (items: ReadonlyArray<{ readonly op: EnvironmentOp }>): EnvironmentOp | null => {
  const ops = new Set(items.map(({ op }) => op));
  const [op] = ops;
  return ops.size === 1 && op !== undefined ? op : null;
};

/** Each environment op: its step title and button, one and many, its status word and pending label. */
const ENVIRONMENT_OPS = {
  create: {
    titleOne: () => 'Create an environment',
    titleMany: (count: number) => `Create ${count} environments`,
    buttonOne: () => 'Create environment',
    buttonMany: (count: number) => `Create ${count} environments`,
    buttonPartial: (kept: number, total: number) => `Create ${kept} of ${total} environments`,
    done: 'Created',
    working: 'Creating…',
  },
  delete: {
    titleOne: () => 'Delete an environment',
    titleMany: (count: number) => `Delete ${count} environments`,
    buttonOne: () => 'Delete environment',
    buttonMany: (count: number) => `Delete ${count} environments`,
    buttonPartial: (kept: number, total: number) => `Delete ${kept} of ${total} environments`,
    done: 'Deleted',
    working: 'Deleting…',
  },
  restore: {
    titleOne: () => 'Restore an environment',
    titleMany: (count: number) => `Restore ${count} environments`,
    buttonOne: () => 'Restore environment',
    buttonMany: (count: number) => `Restore ${count} environments`,
    buttonPartial: (kept: number, total: number) => `Restore ${kept} of ${total} environments`,
    done: 'Restored',
    working: 'Restoring…',
  },
} as const satisfies Record<EnvironmentOp, unknown>;

/** The items of a secrets step that carry a value sealed here on approval. */
export const isValueItem = (item: { readonly op: string }): boolean =>
  item.op === 'set' ||
  item.op === 'paste' ||
  item.op === 'generate' ||
  item.op === 'copy' ||
  item.op === 'move';

/** How many items of a decided step were skipped. */
export const skippedCount = (step: AskStep): number =>
  stepItems(step).filter(({ isSkipped }) => isSkipped).length;

/** Union of user-skipped items and items the store marks unavailable on a pending step. */
export const effectiveSkipped = (
  step: AskStep,
  userSkipped: ReadonlySet<number>,
): ReadonlySet<number> => {
  const skipped = new Set<number>();
  for (const { item, isUnavailable } of stepItems(step)) {
    if (isUnavailable || userSkipped.has(item)) skipped.add(item);
  }
  return skipped;
};

/** Sorted unique earlier steps that any kept item still waits for. */
export const effectiveWaits = (
  step: AskStep,
  skippedItems: ReadonlySet<number>,
): ReadonlyArray<number> => {
  const waits = new Set<number>();
  for (const { item, isUnavailable, waitsFor } of stepItems(step)) {
    if (isUnavailable || skippedItems.has(item)) continue;
    for (const stepIndex of waitsFor) waits.add(stepIndex);
  }
  return [...waits].toSorted((a, b) => a - b);
};

/** Whether skipping leaves nothing left to approve on this step. */
export const isAllSkipped = (
  step: AskStep,
  skippedItems: ReadonlySet<number>,
  end: string | null,
): boolean => {
  const keptCount = stepItems(step).filter(
    ({ item, isUnavailable }) => !isUnavailable && !skippedItems.has(item),
  ).length;
  if (step.type === 'change') return keptCount === 0 && end === 'as-it-is';
  return keptCount === 0;
};

/** Whether per-line skip controls can leave a valid partial approval on this pending step. */
export const canSkipStepItems = (
  step: AskStep,
  { isBlocked, end }: { readonly isBlocked: boolean; readonly end: string | null },
): boolean => {
  if (isBlocked || step.status !== 'pending') return false;
  const availableCount = stepItems(step).filter(({ isUnavailable }) => !isUnavailable).length;
  if (step.type === 'change') {
    return availableCount > 1 || (availableCount === 1 && end !== 'as-it-is');
  }
  return availableCount > 1;
};

/**
 * What a step does, in a few words: its heading, its line in the outline and on the Asks list.
 * One placeholder per wording.
 */
export const stepTitle = (step: AskStep): string => {
  if (step.type === 'access') return `New key: ${step.key.name}`;
  if (step.type === 'change') return `Change key: ${step.key.name}`;
  const count = step.items.length;
  if (step.type === 'environments') {
    const op = soleOpOf(step.items);
    if (op === null) return `Change ${count} environments`;
    return count === 1 ? ENVIRONMENT_OPS[op].titleOne() : ENVIRONMENT_OPS[op].titleMany(count);
  }
  const environments = new Set(step.items.map(({ environmentId }) => environmentId)).size;
  if (environments > 1) return `Change ${count} secrets in ${environments} environments`;
  return count === 1 ? 'Change a secret' : `Change ${count} secrets`;
};

/** The step's primary button, and what it says while it runs. */
export const approveLabel = (
  step: AskStep,
  skippedItems: ReadonlySet<number> = new Set(),
): { readonly label: string; readonly working: string; readonly isDanger: boolean } => {
  if (step.type === 'access') {
    return { label: 'Approve key', working: 'Approving…', isDanger: false };
  }
  if (step.type === 'change') {
    return { label: 'Approve change', working: 'Approving…', isDanger: false };
  }
  if (step.type === 'secrets') {
    const total = step.items.length;
    const kept =
      skippedItems.size === 0
        ? step.items
        : step.items.filter(({ item }) => !skippedItems.has(item));
    const working = kept.some(isValueItem) ? 'Sealing…' : 'Approving…';
    if (kept.length === total || kept.length === 0) {
      return {
        label: total === 1 ? 'Approve secret change' : `Approve ${total} secret changes`,
        working: step.items.some(isValueItem) ? 'Sealing…' : 'Approving…',
        isDanger: false,
      };
    }
    return {
      label: `Approve ${kept.length} of ${total} secret changes`,
      working,
      isDanger: false,
    };
  }
  const total = step.items.length;
  const kept =
    skippedItems.size === 0 ? step.items : step.items.filter(({ item }) => !skippedItems.has(item));
  const stepOp = soleOpOf(step.items);
  const keptOp = soleOpOf(kept);
  const isDanger = kept.some(({ op: each }) => each === 'delete');
  if (kept.length === total || kept.length === 0) {
    const fallbackDanger =
      kept.length === 0 ? step.items.some(({ op: each }) => each === 'delete') : isDanger;
    if (stepOp === null) {
      return {
        label: `Approve ${total} environment changes`,
        working: 'Approving…',
        isDanger: fallbackDanger,
      };
    }
    const { buttonOne, buttonMany, working } = ENVIRONMENT_OPS[stepOp];
    return {
      label: total === 1 ? buttonOne() : buttonMany(total),
      working,
      isDanger: fallbackDanger,
    };
  }
  if (stepOp === null) {
    return {
      label: `Approve ${kept.length} of ${total} environment changes`,
      working: keptOp === null ? 'Approving…' : ENVIRONMENT_OPS[keptOp].working,
      isDanger,
    };
  }
  const { buttonPartial, working } = ENVIRONMENT_OPS[stepOp];
  return {
    label: buttonPartial(kept.length, total),
    working,
    isDanger,
  };
};

/** How an answered step reads: "Created", "Approved", "Rejected". Null while it waits. */
export const statusWord = (step: AskStep): string | null => {
  const word: Record<StepStatus, string | null> = {
    pending: null,
    approved: (() => {
      if (step.type !== 'environments') return 'Approved';
      const op = soleOpOf(step.items);
      return op === null ? 'Approved' : ENVIRONMENT_OPS[op].done;
    })(),
    applied: 'Applied',
    rejected: 'Rejected',
    expired: 'Expired',
    cancelled: 'Withdrawn',
  };
  return word[step.status];
};

/** How a decided step reads in an outline: its status word, plus any skipped count on approval. */
export const decidedWord = (step: AskStep): string | null => {
  const word = statusWord(step);
  if (word === null) return null;
  const lower = word.toLowerCase();
  if (step.status !== 'approved') return lower;
  const skipped = skippedCount(step);
  return skipped > 0 ? `${lower} · ${skipped} skipped` : lower;
};

/** "step 2", "steps 2 and 3", "steps 2, 3 and 4": steps by their place, counted from 1. */
export const stepsWords = (indexes: ReadonlyArray<number>): string => {
  const numbers = indexes.map(index => String(index + 1));
  if (numbers.length <= 1) return `step ${numbers.join('')}`;
  return `steps ${numbers.slice(0, -1).join(', ')} and ${numbers.at(-1)}`;
};

/**
 * Why a pending step is blocked (rejecting is all that is left), as the page judges it: the store says something it
 * needs is gone, or what the page must show to approve it does not open here.
 */
export type Blocked = 'gone' | 'unopened' | 'unverified' | null;

/** A step the owner can answer now: pending, and not waiting for an earlier one (or only rejectable). */
export const isDecidable = (step: AskStep, blocked: Blocked): boolean =>
  step.status === 'pending' && (step.waitsFor.length === 0 || blocked !== null);

/**
 * Where focus goes after step `after` is answered: the next step that can be answered now, then
 * the first such step before it; with none, the first still pending; null when none waits.
 * `after` is -1 when the page opens.
 */
export const nextFocus = <S extends AskStep>(
  steps: ReadonlyArray<S>,
  blockedOf: (step: S) => Blocked,
  after: number,
): number | null => {
  const decidable = steps.filter(step => isDecidable(step, blockedOf(step)));
  return (
    (
      decidable.find(({ index }) => index > after) ??
      decidable[0] ??
      steps.find(({ status }) => status === 'pending')
    )?.index ?? null
  );
};
