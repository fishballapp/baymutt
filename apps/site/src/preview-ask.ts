// The example ask on the page: what AskPreview.astro draws and scripts/landing.ts lets a visitor
// answer. Its words are the ones the real ask page uses.

/** The ends a key step offers: as its select says them, and as a decided key's sentence does. */
export const ENDS = {
  keep: { label: 'Keep as it is: expires in 2 hours', words: 'expires in 2 hours' },
  quarter: { label: '15 minutes after approval', words: 'expires in 15 minutes' },
  hour: { label: '1 hour after approval', words: 'expires in 1 hour' },
  day: { label: '1 day after approval', words: 'expires in 1 day' },
  never: { label: 'Never', words: 'never expires' },
} as const;
export type End = keyof typeof ENDS;

export const isEnd = (value: string): value is End => Object.hasOwn(ENDS, value);

export type KeyEnds = { readonly asked: End; readonly options: readonly End[] };

/** An end in its select: the one the agent asked for says so. */
export const endLabel = (end: End, { asked }: KeyEnds) =>
  `${ENDS[end].label}${end === asked ? ', as asked' : ''}`;

export type PreviewStep = {
  readonly title: string;
  /** Null for the one step that leaves its reason to the ask's. */
  readonly reason: string | null;
  readonly approve: string;
  /** It names the environment step 1 creates, so it waits for that step. */
  readonly isAfterFirst: boolean;
  /** Null for a step that is not about a key. */
  readonly ends: KeyEnds | null;
};

const LIFETIMES = ['quarter', 'hour', 'day', 'never'] as const;

export const STEPS = {
  environments: {
    title: 'Change 3 environments',
    reason: null,
    approve: 'Approve 3 environment changes',
    isAfterFirst: false,
    ends: null,
  },
  secrets: {
    title: 'Change 6 secrets in 2 environments',
    reason: 'populate staging and roll back the broken webhook secret',
    approve: 'Approve 6 secret changes',
    isAfterFirst: true,
    ends: null,
  },
  agentKey: {
    title: 'New key: Billing cutover',
    reason: 'run the migration and check webhooks in this session',
    approve: 'Approve key',
    isAfterFirst: true,
    ends: { asked: 'hour', options: LIFETIMES },
  },
  serviceAccount: {
    title: 'New key: Billing CI',
    reason: 'deploy the billing worker from GitHub Actions',
    approve: 'Approve key',
    isAfterFirst: false,
    ends: { asked: 'never', options: LIFETIMES },
  },
  change: {
    title: 'Change key: App deploy',
    reason: 'add billing production and drop the retired preview',
    approve: 'Approve change',
    isAfterFirst: false,
    ends: { asked: 'day', options: ['keep', ...LIFETIMES] },
  },
} as const satisfies Record<string, PreviewStep>;
export type StepId = keyof typeof STEPS;

export const STEP_IDS = [
  'environments',
  'secrets',
  'agentKey',
  'serviceAccount',
  'change',
] as const satisfies readonly StepId[];

/** A sample on a host that cannot exist. Its size is shown as the real page shows one: the value's
    own UTF-8 bytes. */
export const PROPOSED_VALUE = 'https://example@o00000.ingest.sentry.invalid/00000';
export const PROPOSED_BYTES = new TextEncoder().encode(PROPOSED_VALUE).length;

export const SAMPLE_PASTE = 'sk_test_example_not_a_real_key';
