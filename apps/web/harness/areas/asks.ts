// The asks area's steps: what `baymutt ask` sends, answered on the ask page step by step, and
// each approval checked from the terminal (`ask wait`) and from what it made.
import type { BrowserContext, Page } from '@playwright/test';
import {
  check,
  d1,
  fail,
  MINUTE_MS,
  pick,
  type Run,
  sendAsk,
  shooter,
  sqlText,
  startAsk,
  varlockLoads,
  WEB,
  waitAsk,
} from '../support.ts';

const shots = shooter('asks');
// The pointer leaves the page first, so no line of the outline is drawn hovered.
const shoot = async (page: Page, name: string) => {
  await page.mouse.move(0, 0);
  await shots.shoot(page, name);
};
const shootPhone = async (page: Page, name: string) => {
  await page.mouse.move(0, 0);
  await shots.shootPhone(page, name);
};

/** Made-up values the asks propose; none is real. */
export const ACCOUNT_ID = '8f3c1a9e27d64b05a1c3e9f7d2b8460e';
const SENTRY_DSN = 'https://made-up-key@example.test/4504';
const STRIPE_KEY = 'sk_test_made_up_51Nq8ZbHk2vXcR7tYw4mLp0aQ';
const RESEND_KEY = 're_made_up_8Kq2mZt5_Ux7VbN4wQyE1hRdLp9';
const NOTE = 'acme/app/production is prod; read acme/app/staging instead';

const outlineItem = (page: Page, index: number) => page.locator('.outline-item').nth(index);

const focusedHeading = (page: Page) => page.locator('section.step h2');

/** Waits for the step in focus to be `title`, numbered `number`. */
const focusIs = async (page: Page, number: number, title: string) => {
  await focusedHeading(page).filter({ hasText: title }).waitFor();
  return (
    (await focusedHeading(page).innerText()).replace(/\s+/g, ' ').trim() === `${number} ${title}` &&
    (await outlineItem(page, number - 1).getAttribute('aria-current')) === 'step'
  );
};

/** Waits for the outline's line `index` to read `word`: the page has read the ask again. */
const wordIs = (page: Page, index: number, word: string) =>
  outlineItem(page, index).locator('.outline-word').filter({ hasText: word }).waitFor();

const wordOf = async (page: Page, index: number) =>
  (await outlineItem(page, index).locator('.outline-word').innerText()).trim();

/** An ask of three steps, decided one by one: create, reject with a note, then the values. */
const setUpTheWorker = async ({ laptop, page }: Pick<Run, 'laptop' | 'page'>) => {
  const ask = sendAsk(
    laptop,
    {
      reason: 'set up the new worker',
      steps: [
        { type: 'environments', items: [{ op: 'create', environment: 'acme/worker/staging' }] },
        {
          type: 'access',
          reason: 'deploy the worker from this session',
          name: 'Deploy the worker',
          read: ['acme/worker/staging', 'acme/app/production'],
          expires: '1h',
        },
        {
          type: 'secrets',
          items: [
            {
              op: 'set',
              environment: 'acme/worker/staging',
              name: 'CLOUDFLARE_ACCOUNT_ID',
              from: { file: '$DIR/account-id' },
            },
            {
              op: 'set',
              environment: 'acme/worker/staging',
              name: 'SENTRY_DSN',
              from: { file: '$DIR/sentry' },
            },
            { op: 'generate', environment: 'acme/worker/staging', name: 'SESSION_SECRET' },
            {
              op: 'paste',
              environment: 'acme/app/production',
              name: 'STRIPE_SECRET_KEY',
              hint: 'Stripe dashboard, Developers, API keys',
            },
            { op: 'paste', environment: 'acme/app/production', name: 'RESEND_API_KEY' },
          ],
        },
      ],
    },
    { 'account-id': ACCOUNT_ID, sentry: SENTRY_DSN },
  );
  check('`baymutt ask` prints the ask page’s link', ask.url.includes('/orgs/acme/ask/'));

  await page.goto(`${WEB}/orgs/acme/asks`);
  await page.getByRole('heading', { name: 'Asks', exact: true }).waitFor();
  await page.locator('.row-wait').first().waitFor();
  check(
    'Asks lists the waiting ask with its steps, and the nav counts it',
    (await page.getByText('“set up the new worker”').count()) === 1 &&
      (await page.locator('.row-wait .about').count()) === 3 &&
      (await page.locator('.nav-item[aria-current] .nav-count').innerText()).startsWith('1'),
  );
  await shoot(page, 'p01-asks');
  await page.getByRole('link', { name: 'Review' }).click();
  await page.getByRole('heading', { name: '“set up the new worker”' }).waitFor();
  check('Review opens the ask’s own page', page.url() === ask.url);
  check(
    'the ask opens on step 1, with the outline saying what waits for it',
    (await focusIs(page, 1, 'Create an environment')) &&
      (await wordOf(page, 1)) === 'waits for step 1' &&
      (await wordOf(page, 2)) === 'waits for step 1' &&
      (await page.title()) === 'Ask: set up the new worker · Acme · baymutt' &&
      (await page.locator('.dbar-back').innerText()).replace(/\s+/g, ' ') === 'Asks 1 waiting',
  );
  await shoot(page, 'p02-ask');
  await shootPhone(page, 'p02b-ask-phone');

  await outlineItem(page, 2).click();
  check(
    'any line of the outline opens its step; one that waits says why its Approve is closed',
    (await focusIs(page, 3, 'Change 5 secrets in 2 environments')) &&
      (await page.getByRole('button', { name: 'Approve 5 secret changes' }).isDisabled()) &&
      (await page
        .getByText('You can approve when step 1 is approved and both values are pasted.')
        .count()) === 1,
  );
  check(
    'the proposed values open in this browser, masked with their size',
    (await page
      .getByRole('button', { name: 'Reveal proposed value for CLOUDFLARE_ACCOUNT_ID' })
      .count()) === 1 &&
      (await page.getByText('32 B').count()) === 1 &&
      !(await page.content()).includes(ACCOUNT_ID),
  );
  check(
    'a paste item’s hint, sealed by the CLI, opens in this browser under its field',
    (await page.getByText('Where to find it: Stripe dashboard, Developers, API keys').count()) ===
      1,
  );
  await shoot(page, 'p03-ask-ahead');
  await shootPhone(page, 'p03b-ask-ahead-phone');

  await outlineItem(page, 0).click();
  await page.getByRole('button', { name: 'Create environment' }).click();
  await wordIs(page, 0, 'created');
  check(
    'creating the environment moves focus to the next step, which no longer waits',
    (await focusIs(page, 2, 'New key: Deploy the worker')) &&
      (await wordOf(page, 0)) === 'created' &&
      (await page.getByRole('button', { name: 'Approve key' }).isEnabled()) &&
      (await shownInEnds(page)) === '1 hour after approval, as asked',
  );
  await page.getByRole('button', { name: 'Add a note' }).click();
  await page.getByLabel('Note to Work laptop').fill('x'.repeat(2049));
  check(
    'a note over 2 KiB is refused in its field, and holds the answer back',
    (await page.getByText('The note can be at most 2,048 bytes; this is 2,049 bytes.').count()) ===
      1 && (await page.getByRole('button', { name: 'Reject', exact: true }).isDisabled()),
  );
  await page.getByLabel('Note to Work laptop').fill(NOTE);
  await page.getByRole('button', { name: 'Reject', exact: true }).click();
  await wordIs(page, 1, 'rejected');
  check(
    'rejecting moves focus to the next step that can be answered',
    (await focusIs(page, 3, 'Change 5 secrets in 2 environments')) &&
      (await wordOf(page, 1)) === 'rejected' &&
      (await page.getByText('You can approve when both values are pasted.').count()) === 1,
  );
  await shoot(page, 'p04-ask-next');
  await shootPhone(page, 'p04b-ask-next-phone');

  await outlineItem(page, 1).click();
  await focusIs(page, 2, 'New key: Deploy the worker');
  check(
    'a step answered here, opened again, shows its answer and its note, and no buttons',
    /^Rejected just now\.$/.test((await page.locator('.step-status').innerText()).trim()) &&
      (await page.getByText(`Your note: “${NOTE}”`).count()) === 1 &&
      (await page.locator('section.step button').count()) === 0,
  );
  await shoot(page, 'p05-ask-decided');

  await outlineItem(page, 2).click();
  await page
    .getByRole('button', { name: 'Reveal proposed value for CLOUDFLARE_ACCOUNT_ID' })
    .click();
  check('Reveal shows the proposed value', (await page.getByText(ACCOUNT_ID).count()) === 1);
  await page.getByLabel('STRIPE_SECRET_KEY', { exact: true }).fill(STRIPE_KEY);
  await page.getByLabel('RESEND_API_KEY', { exact: true }).fill(RESEND_KEY);
  await shoot(page, 'p06-ask-values');
  await page.getByRole('button', { name: 'Approve 5 secret changes' }).click();
  await page.getByRole('heading', { name: 'Ask answered' }).waitFor();
  check(
    'once every step is answered, the ask says so with each step’s result',
    (await page.locator('.outline-word').allInnerTexts()).join(',') ===
      'created,rejected,approved' &&
      (await page.getByRole('button', { name: 'Keep tab open' }).count()) === 0,
  );
  await shoot(page, 'p07-ask-answered');

  const waited = waitAsk(laptop, ask.id);
  check(
    '`ask wait` prints each step, with the owner’s note opened by the login, and exits 4 on a rejection',
    waited.status === 4 &&
      waited.steps.map(({ status }) => status).join(',') === 'approved,rejected,approved' &&
      waited.steps[1]?.note === NOTE &&
      waited.steps[2]?.note === undefined,
  );
  const names = (environment: string) =>
    (laptop.cli(['secret', 'list', environment]).json?.secrets ?? []).map(
      (secret: { name: string }) => secret.name,
    );
  check(
    'the approved step wrote every value, each to its environment',
    ['CLOUDFLARE_ACCOUNT_ID', 'SENTRY_DSN', 'SESSION_SECRET'].every(name =>
      names('acme/worker/staging').includes(name),
    ) &&
      ['STRIPE_SECRET_KEY', 'RESEND_API_KEY'].every(name =>
        names('acme/app/production').includes(name),
      ),
  );
  return ask;
};

const shownInEnds = (page: Page) =>
  page.getByRole('combobox', { name: 'Ends', exact: true }).innerText();

/** A step that needs an environment an earlier step was to create, once that step is rejected. */
const rejectedDependency = async ({ laptop, page }: Pick<Run, 'laptop' | 'page'>) => {
  const ask = sendAsk(laptop, {
    reason: 'add a preview',
    steps: [
      { type: 'environments', items: [{ op: 'create', environment: 'acme/worker/preview' }] },
      {
        type: 'secrets',
        items: [{ op: 'generate', environment: 'acme/worker/preview', name: 'PREVIEW_TOKEN' }],
      },
    ],
  });
  await page.goto(ask.url);
  await focusIs(page, 1, 'Create an environment');
  await page.getByRole('button', { name: 'Reject', exact: true }).click();
  await wordIs(page, 1, 'reject only');
  check(
    'once the step it needed is rejected, a step is blocked, and focus moves to it',
    (await focusIs(page, 2, 'Change a secret')) &&
      (await wordOf(page, 1)) === 'reject only' &&
      (await page
        .locator('.warnline')
        .innerText()
        .then(text =>
          text.startsWith(
            'Step 1 was rejected, so acme/worker/preview is unavailable. This step can only be rejected.',
          ),
        )) &&
      (await page.locator('.step-answer .btn.primary, .step-answer .btn.danger').count()) === 0,
  );
  await shoot(page, 'p08-ask-rejected-dependency');
  await shootPhone(page, 'p08b-ask-rejected-dependency-phone');
  await page.getByRole('button', { name: 'Reject', exact: true }).click();
  await page.getByRole('heading', { name: 'Ask answered' }).waitFor();
};

/** One step: no outline. Approved with a shorter end than asked; the key file reads. */
const oneStep = async ({ laptop, page }: Pick<Run, 'laptop' | 'page'>) => {
  const ask = sendAsk(laptop, {
    reason: 'check the Stripe webhook config',
    steps: [
      {
        type: 'access',
        name: 'Stripe webhook check',
        read: ['acme/app/production'],
        expires: '1h',
      },
    ],
  });
  await page.goto(ask.url);
  await page.getByRole('heading', { name: '“check the Stripe webhook config”' }).waitFor();
  check(
    'an ask of one step has no outline, and reads as its one decision',
    (await page.locator('.outline').count()) === 0 &&
      (await page.locator('.ask').innerText()) ===
        'Work laptop asks for a new key, Stripe webhook check' &&
      (await page.title()) === 'New key: Stripe webhook check · Acme · baymutt',
  );
  await shoot(page, 'p09-ask-one');
  await shootPhone(page, 'p09b-ask-one-phone');
  await pick(page, 'Ends', /^15 minutes after approval/);
  await page.getByRole('button', { name: 'Approve key' }).click();
  await page.getByRole('heading', { name: 'Ask answered' }).waitFor();
  const waited = waitAsk(laptop, ask.id);
  const [step] = waited.steps;
  check(
    'the terminal gets the key file, ending when the owner chose',
    waited.status === 0 &&
      typeof step?.keyFile === 'string' &&
      typeof step?.expiresAt === 'number' &&
      Math.abs(step.expiresAt - (Date.now() + 15 * MINUTE_MS)) < 2 * MINUTE_MS,
  );
  const keyFile = step?.keyFile ?? fail('no key file');
  const agentEnv = { ...laptop.env, BAYMUTT_KEY_FILE: keyFile };
  const loaded = varlockLoads(agentEnv, 'acme/app/production', { STRIPE_SECRET_KEY: STRIPE_KEY });
  check(
    `the approved key reads the value pasted on the ask page${loaded.isLoaded ? '' : `: ${loaded.stderr}`}`,
    loaded.isLoaded,
  );
  const [made] = d1(`SELECT key_id FROM ask_step WHERE ask_id = ${sqlText(ask.id)}`);
  const keyId =
    typeof made?.key_id === 'string' ? made.key_id : fail('the access step made no key');
  return { keyId, agentEnv };
};

/**
 * `baymutt ask` as it runs by default: it prints the link at once, and ends once the owner has
 * answered. Rejected, so it leaves no key for the Keys page to count.
 */
const waitsByDefault = async ({ laptop, page }: Pick<Run, 'laptop' | 'page'>) => {
  const running = startAsk(laptop, {
    reason: 'check the webhook once more',
    steps: [
      { type: 'access', name: 'Webhook check', read: ['acme/app/production'], expires: '1h' },
      { type: 'access', name: 'Webhook check, again', read: ['acme/app/production'] },
    ],
  });
  const printed = await running.printedLink;
  const link: { id?: string; url?: string; next?: string } = JSON.parse(
    `${printed.split('\n}\n')[0]}\n}`,
  );
  check(
    'a plain `baymutt ask` prints the link and says it is still running, and keeps running',
    link.url?.includes('/orgs/acme/ask/') === true &&
      /still running/.test(link.next ?? '') &&
      running.isRunning(),
  );
  const second = laptop.cli(['ask', 'wait', link.id ?? fail('no id'), '--timeout', '0']);
  check(
    'an `ask wait` run from habit beside it is refused, naming the process that waits',
    second.status === 6 && /already waiting on ask/.test(second.stderr),
  );
  await page.goto(link.url ?? fail('no link'));
  await page.getByRole('button', { name: 'Reject', exact: true }).click();
  const isStepOnePrinted = async () => {
    const deadline = Date.now() + 30_000;
    while (!running.output().includes('"rejected"') && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    return running.output().includes('"rejected"');
  };
  check(
    'a step answered is printed at once, while the ask still waits on the next',
    (await isStepOnePrinted()) && running.isRunning(),
  );
  await page.getByRole('button', { name: 'Reject', exact: true }).click();
  await page.getByRole('heading', { name: 'Ask answered' }).waitFor();
  const { status, stdout } = await running.done;
  const answered = stdout
    .slice(printed.indexOf('\n}\n') + 3)
    .split('\n')
    .filter(line => line.startsWith('{'))
    .map(line => JSON.parse(line) as { index?: number; status?: string });
  check(
    'and ends by itself once the owner has answered the last, with `ask wait`’s lines and exit code',
    status === 4 &&
      answered.map(({ index, status: line }) => `${index}:${line}`).join(',') ===
        '0:rejected,1:rejected',
  );
};

/** A change to that key: it adds read on the environment the first ask made. */
const changeTheKey = async ({
  laptop,
  page,
  keyId,
  agentEnv,
}: Pick<Run, 'laptop' | 'page'> & {
  readonly keyId: string;
  readonly agentEnv: NodeJS.ProcessEnv;
}) => {
  const ask = sendAsk(laptop, {
    reason: 'check the worker’s account too',
    steps: [{ type: 'change', key: keyId, read: ['acme/worker/staging'] }],
  });
  await page.goto(ask.url);
  await page.getByRole('heading', { name: '“check the worker’s account too”' }).waitFor();
  check(
    'a change shows what the key reads now and what it adds, and keeps its end by default',
    (await page.getByText('Already reads').count()) === 1 &&
      (await page.getByText('Add read access').count()) === 1 &&
      (await shownInEnds(page)).startsWith('Keep as it is: expires in'),
  );
  await page.getByRole('button', { name: 'Approve change' }).click();
  await page.getByRole('heading', { name: 'Ask answered' }).waitFor();
  check('`ask wait` finishes the change', waitAsk(laptop, ask.id).status === 0);
  const loaded = varlockLoads(agentEnv, 'acme/worker/staging', {
    CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID,
  });
  check(
    `the changed key reads the value the first ask proposed, as the owner's browser sealed it${loaded.isLoaded ? '' : `: ${loaded.stderr}`}`,
    loaded.isLoaded,
  );
};

/** A proposed value the store moved to another secret does not open, and blocks its step. */
const unverifiedValue = async ({ laptop, page }: Pick<Run, 'laptop' | 'page'>) => {
  const ask = sendAsk(
    laptop,
    {
      reason: 'set the mail keys',
      steps: [
        {
          type: 'secrets',
          items: [
            {
              op: 'set',
              environment: 'acme/app/production',
              name: 'MAIL_FROM',
              from: { file: '$DIR/a' },
            },
            {
              op: 'set',
              environment: 'acme/app/production',
              name: 'MAIL_REPLY_TO',
              from: { file: '$DIR/b' },
            },
          ],
        },
      ],
    },
    { a: 'noreply@example.test', b: 'support@example.test' },
  );
  // A store that swaps two proposals: each is bound to its own secret, so neither opens.
  d1(`UPDATE ask_item SET proposed_value = (
        SELECT proposed_value FROM ask_item WHERE ask_id = ${sqlText(ask.id)} AND position = 1)
      WHERE ask_id = ${sqlText(ask.id)} AND position = 0`);
  await page.goto(ask.url);
  await page.getByText('Proposed value could not be verified').waitFor();
  check(
    'a proposed value that does not open is shown as unverifiable, and the step is blocked',
    (await page.getByText('Proposed value could not be verified').count()) === 1 &&
      (await page.locator('.warnline').innerText()) ===
        'Your vault could not verify that the proposed value came from Work laptop. This step can only be rejected.' &&
      (await page.locator('.step-answer .btn.primary, .step-answer .btn.danger').count()) === 0,
  );
  await shoot(page, 'p10-ask-unverified');
  await page.getByRole('button', { name: 'Reject', exact: true }).click();
  await page.getByRole('heading', { name: 'Ask answered' }).waitFor();
};

/** A secret written after the page read it: refused, re-read, and approved again as typed. */
const writtenSince = async ({ laptop, page }: Pick<Run, 'laptop' | 'page'>) => {
  const ask = sendAsk(laptop, {
    reason: 'rotate the Resend key',
    steps: [
      {
        type: 'secrets',
        items: [{ op: 'paste', environment: 'acme/app/production', name: 'RESEND_API_KEY' }],
      },
    ],
  });
  await page.goto(ask.url);
  await page.getByLabel('RESEND_API_KEY').fill(`${RESEND_KEY}-rotated`);
  await page.getByRole('button', { name: 'Add a note' }).click();
  await page.getByLabel('Note to Work laptop').fill('rotated');
  d1(`UPDATE secret SET latest_version = latest_version + 1
      WHERE (environment_id, name) = (
        SELECT environment_id, secret_name FROM ask_item WHERE ask_id = ${sqlText(ask.id)})`);
  await page.getByRole('button', { name: 'Approve secret change' }).click();
  await page
    .getByRole('alert')
    .filter({
      hasText:
        'Something changed since this ask was made. The ask has been refreshed; review the step and try again.',
    })
    .waitFor();
  check(
    'a secret written since the page read it is refused in place, and nothing typed is lost',
    (await page.getByLabel('RESEND_API_KEY').inputValue()) === `${RESEND_KEY}-rotated` &&
      (await page.getByLabel('Note to Work laptop').inputValue()) === 'rotated',
  );
  await shoot(page, 'p11-ask-written-since');
  await page.getByRole('button', { name: 'Approve secret change' }).click();
  await page.getByRole('heading', { name: 'Ask answered' }).waitFor();
  const waited = waitAsk(laptop, ask.id);
  check(
    'approved again, it goes through, with the note',
    waited.status === 0 && waited.steps[0]?.note === 'rotated',
  );
};

/** A long ask, drawn as it arrives, then withdrawn by its agent while the page is open. */
const withdrawn = async ({ laptop, page }: Pick<Run, 'laptop' | 'page'>) => {
  const ask = sendAsk(laptop, {
    reason: 'hand CI its key and clean up',
    steps: [
      {
        type: 'access',
        name: 'App CI',
        read: ['acme/app/production'],
        command: ['node', '-e', 'process.stdin.resume()'],
      },
      {
        type: 'secrets',
        reason: 'the new token was rejected by Stripe',
        items: [
          {
            op: 'rollback',
            environment: 'acme/app/production',
            name: 'RESEND_API_KEY',
            version: 1,
          },
          { op: 'generate', environment: 'acme/app/production', name: 'WEBHOOK_SECRET' },
        ],
      },
      { type: 'environments', items: [{ op: 'delete', environment: 'acme/worker/staging' }] },
    ],
  });
  await page.goto(ask.url);
  await focusIs(page, 1, 'New key: App CI');
  check(
    'a key piped into a command is a service account, with no end as asked',
    (await page.getByText(/^The new service account key can only read\./).count()) === 1 &&
      (await shownInEnds(page)) === 'Never, as asked',
  );
  await shoot(page, 'p12-ask-service-account');
  await outlineItem(page, 2).click();
  check(
    'deleting an environment is the danger button, and says what follows',
    (
      await page.getByRole('button', { name: 'Delete environment' }).getAttribute('class')
    )?.includes('danger') === true &&
      (await page.getByText('The environment goes to the bin for 30 days.').count()) === 1,
  );
  check('`ask cancel` withdraws it', laptop.cli(['ask', 'cancel', ask.id]).status === 0);
  await page.getByRole('button', { name: 'Delete environment' }).click();
  await page.getByRole('heading', { name: 'Ask withdrawn' }).waitFor();
  check(
    'an answer to a withdrawn ask reads it again, and says it was withdrawn',
    (await page.locator('.outline-word').allInnerTexts()).join(',') ===
      'withdrawn,withdrawn,withdrawn',
  );
  await shoot(page, 'p13-ask-withdrawn');
};

/** An ask nobody answered within the hour. */
const expired = async ({ laptop, page }: Pick<Run, 'laptop' | 'page'>) => {
  const ask = sendAsk(laptop, {
    reason: 'make a scratch environment',
    steps: [{ type: 'environments', items: [{ op: 'create', environment: 'acme/scratch' }] }],
  });
  d1(`UPDATE ask SET created_at = created_at - 2 * 3600 * 1000 WHERE id = ${sqlText(ask.id)}`);
  await page.goto(ask.url);
  await page.getByRole('heading', { name: 'Ask expired' }).waitFor();
  check(
    'an expired ask says nobody answered it in time',
    (await page
      .getByText('Work laptop asked for it, and nobody answered step 1 within an hour.')
      .count()) === 1,
  );
  await shoot(page, 'p14-ask-expired');
  await shootPhone(page, 'p14b-ask-expired-phone');
};

const skippedOf = (step: unknown): ReadonlyArray<unknown> => {
  if (typeof step !== 'object' || step === null || !('skipped' in step)) return [];
  return Array.isArray(step.skipped) ? step.skipped : [];
};

/**
 * Skipping items per line: step 1 creates 1 of 2 environments with a reason, making step 2's
 * secret in the skipped environment auto-unavailable; skipping an unwanted paste unblocks Approve.
 */
const skipItems = async ({ laptop, page }: Pick<Run, 'laptop' | 'page'>) => {
  const envSkipReason = 'not needed for this test';
  const secretSkipReason = 'use the staging webhook key instead';
  const keepPasteValue = 'pk_test_made_up_partial_keep_value';
  const ask = sendAsk(laptop, {
    reason: 'set up partial worker environments',
    steps: [
      {
        type: 'environments',
        items: [
          { op: 'create', environment: 'acme/worker/partial-keep' },
          { op: 'create', environment: 'acme/worker/partial-skip' },
        ],
      },
      {
        type: 'secrets',
        items: [
          { op: 'paste', environment: 'acme/worker/partial-keep', name: 'PARTIAL_KEEP_KEY' },
          { op: 'paste', environment: 'acme/worker/partial-keep', name: 'PARTIAL_SKIP_PASTE' },
          { op: 'generate', environment: 'acme/worker/partial-skip', name: 'PARTIAL_UNAVAILABLE' },
        ],
      },
    ],
  });
  await page.goto(ask.url);
  await focusIs(page, 1, 'Create 2 environments');
  await page.getByRole('button', { name: 'Skip acme/worker/partial-skip' }).click();
  const envReason = page
    .locator('.grants li.is-skipped')
    .filter({ hasText: 'partial-skip' })
    .getByLabel('Reason (optional)');
  await envReason.waitFor();
  await envReason.fill(envSkipReason);
  check(
    'skipping an environment updates the primary button and keeps the other item active',
    (await page.getByRole('button', { name: 'Create 1 of 2 environments' }).isEnabled()) &&
      (await page
        .getByRole('button', { name: 'Undo skipping acme/worker/partial-skip' })
        .count()) === 1,
  );
  await page.getByRole('button', { name: 'Create 1 of 2 environments' }).click();
  await wordIs(page, 0, 'created · 1 skipped');
  await focusIs(page, 2, 'Change 3 secrets in 2 environments');
  check(
    'a secret in the skipped environment is automatically unavailable, with no skip or undo control',
    (await page.getByText('step 1 skipped it').count()) === 1 &&
      (await page
        .locator('.grants li.is-skipped')
        .filter({ hasText: 'PARTIAL_UNAVAILABLE' })
        .count()) === 1 &&
      (await page.getByRole('button', { name: 'Skip PARTIAL_UNAVAILABLE' }).count()) === 0 &&
      (await page.getByRole('button', { name: 'Undo skipping PARTIAL_UNAVAILABLE' }).count()) === 0,
  );
  await page.getByLabel('PARTIAL_KEEP_KEY', { exact: true }).fill(keepPasteValue);
  check(
    'Approve still waits while the second paste is empty',
    await page.getByRole('button', { name: 'Approve 2 of 3 secret changes' }).isDisabled(),
  );
  await page.getByRole('button', { name: 'Skip PARTIAL_SKIP_PASTE' }).click();
  const secretReason = page
    .locator('.grants li.is-skipped')
    .filter({ hasText: 'PARTIAL_SKIP_PASTE' })
    .getByLabel('Reason (optional)');
  await secretReason.waitFor();
  await secretReason.fill(secretSkipReason);
  check(
    'skipping the unwanted paste unblocks Approve for the remaining secret',
    await page.getByRole('button', { name: 'Approve 1 of 3 secret changes' }).isEnabled(),
  );
  await shoot(page, 'p16-ask-skip');
  await shootPhone(page, 'p16b-ask-skip-phone');

  // Reopen step 1 before finishing step 2 to inspect the decided skipped item and its reason.
  await outlineItem(page, 0).click();
  await focusIs(page, 1, 'Create 2 environments');
  check(
    'reopening a partially approved step shows the skipped item crossed out with its reason',
    (await page.locator('.grants li.is-skipped').filter({ hasText: 'partial-skip' }).count()) ===
      1 && (await page.getByText(`Your reason: “${envSkipReason}”`).count()) === 1,
  );
  await shoot(page, 'p17-ask-skip-decided');

  await outlineItem(page, 1).click();
  await focusIs(page, 2, 'Change 3 secrets in 2 environments');
  await page.getByRole('button', { name: 'Approve 1 of 3 secret changes' }).click();
  await page.getByRole('heading', { name: 'Ask answered' }).waitFor();
  check(
    'the answered outcome reports skipped counts per step',
    (await page.locator('.outline-word').allInnerTexts()).join(',') ===
      'created · 1 skipped,approved · 2 skipped',
  );

  const waited = waitAsk(laptop, ask.id);
  const step0Skipped = skippedOf(waited.steps[0]);
  const step1Skipped = skippedOf(waited.steps[1]);
  check(
    '`ask wait` exits 0 on partial approval and prints skipped items with their decrypted reasons',
    waited.status === 0 &&
      waited.steps.map(({ status }) => status).join(',') === 'approved,approved' &&
      step0Skipped.length === 1 &&
      JSON.stringify(step0Skipped).includes(envSkipReason) &&
      step1Skipped.length === 2 &&
      JSON.stringify(step1Skipped).includes(secretSkipReason),
  );
  const envs = (laptop.cli(['env', 'list']).json?.environments ?? []).map(
    (environment: { name: string }) => environment.name,
  );
  const secretsInKeep = (
    laptop.cli(['secret', 'list', 'acme/worker/partial-keep']).json?.secrets ?? []
  ).map((secret: { name: string }) => secret.name);
  check(
    'only the kept environment and kept secret were created',
    envs.includes('worker/partial-keep') &&
      !envs.includes('worker/partial-skip') &&
      secretsInKeep.includes('PARTIAL_KEEP_KEY') &&
      !secretsInKeep.includes('PARTIAL_SKIP_PASTE'),
  );
};

/**
 * Copying and moving secrets in an ask: same-name copy, renamed cross-env move, and overwrite of
 * an existing secret — re-sealed in the owner's browser without granting the agent read access.
 */
const copyAndMove = async ({ laptop, page }: Pick<Run, 'laptop' | 'page'>) => {
  const ask = sendAsk(laptop, {
    reason: 'copy shared keys and move the partial key to staging',
    steps: [
      {
        type: 'secrets',
        items: [
          {
            op: 'copy',
            environment: 'acme/worker/partial-keep',
            name: 'RESEND_API_KEY',
            from: { environment: 'acme/app/production' },
          },
          {
            op: 'move',
            environment: 'acme/worker/staging',
            name: 'MOVED_KEEP_KEY',
            from: { environment: 'acme/worker/partial-keep', name: 'PARTIAL_KEEP_KEY' },
          },
          {
            op: 'copy',
            environment: 'acme/worker/staging',
            name: 'SENTRY_DSN',
            from: { environment: 'acme/app/production', name: 'STRIPE_SECRET_KEY' },
            overwrite: true,
          },
        ],
      },
    ],
  });
  await page.goto(ask.url);
  await page.getByText('from acme/app/production').waitFor();
  check(
    'copy and move items show source environment, rename, overwrite warning, and bin notice',
    (await page.getByText('from acme/app/production').count()) === 1 &&
      (await page.getByText('from PARTIAL_KEEP_KEY in acme/worker/partial-keep').count()) === 1 &&
      (await page.getByText('from STRIPE_SECRET_KEY in acme/app/production').count()) === 1 &&
      (await page.getByText('overwrites existing').count()) === 1 &&
      (await page
        .getByText(
          'Values are sealed in your browser. baymutt cannot read them. The moved original goes to the bin for 30 days.',
        )
        .count()) === 1,
  );
  await shoot(page, 'p18-ask-copy-move');
  await shootPhone(page, 'p18b-ask-copy-move-phone');
  await page.getByRole('button', { name: 'Approve 3 secret changes' }).click();
  await page.getByRole('heading', { name: 'Ask answered' }).waitFor();
  const waited = waitAsk(laptop, ask.id);
  const stagingSecrets = (
    laptop.cli(['secret', 'list', 'acme/worker/staging']).json?.secrets ?? []
  ).map((secret: { name: string }) => secret.name);
  const keepSecrets = (
    laptop.cli(['secret', 'list', 'acme/worker/partial-keep']).json?.secrets ?? []
  ).map((secret: { name: string }) => secret.name);
  const inBin = (laptop.cli(['bin', 'list']).json?.secrets ?? []).map(
    (secret: { name: string }) => secret.name,
  );
  check(
    'approving copy and move writes the destinations, keeps copy source, and bins move source',
    waited.status === 0 &&
      keepSecrets.includes('RESEND_API_KEY') &&
      !keepSecrets.includes('PARTIAL_KEEP_KEY') &&
      stagingSecrets.includes('MOVED_KEEP_KEY') &&
      inBin.includes('PARTIAL_KEEP_KEY'),
  );
  // Restore the moved source so the bin stays clean for the later Bin checks, proving rollback works.
  const restoreAsk = sendAsk(laptop, {
    reason: 'restore moved source after verifying bin',
    steps: [
      {
        type: 'secrets',
        items: [
          { op: 'restore', environment: 'acme/worker/partial-keep', name: 'PARTIAL_KEEP_KEY' },
        ],
      },
    ],
  });
  await page.goto(restoreAsk.url);
  await page.getByRole('button', { name: 'Approve secret change' }).click();
  await page.getByRole('heading', { name: 'Ask answered' }).waitFor();
  check(
    'the moved source restores cleanly from the bin',
    waitAsk(laptop, restoreAsk.id).status === 0,
  );
};

const AUTO_CLOSE_MS = 10_000;

/** Opens `url` in a fresh tab with a single history entry (`history.length === 1`), as a terminal link does. */
const openFreshTab = async (context: BrowserContext, url: string) => {
  const tab = await context.newPage();
  await tab.evaluate(target => {
    window.location.replace(target);
  }, url);
  return tab;
};

/**
 * Auto-closing the answered screen on a tab opened straight to an ask: closes after 10 seconds,
 * cancels when navigating away or pressing Keep tab open, and stays open when revisiting an answered ask.
 */
const autoClose = async ({ context, laptop }: Pick<Run, 'context' | 'laptop'>) => {
  await context.clock.install();
  const makeAsk = (reason: string) =>
    sendAsk(laptop, {
      reason,
      steps: [
        {
          type: 'secrets',
          items: [
            {
              op: 'generate',
              environment: 'acme/worker/partial-keep',
              name: 'PARTIAL_KEEP_KEY',
            },
          ],
        },
      ],
    });

  // 1. Fresh tab opened straight to the ask closes itself 10 seconds after approval.
  const first = makeAsk('rotate the partial worker key');
  const closingTab = await openFreshTab(context, first.url);
  try {
    await closingTab.getByRole('button', { name: 'Approve secret change' }).click();
    await closingTab.getByRole('heading', { name: 'Ask answered' }).waitFor();
    await closingTab.getByRole('button', { name: 'Keep tab open' }).waitFor();
    // Freeze the countdown at the browser's own clock while taking desktop, phone and dark captures,
    // then resume the shared context clock so later drive steps (Base UI popups/timers) keep ticking.
    await context.clock.pauseAt(await closingTab.evaluate(() => Date.now()));
    const countdownText = ((await closingTab.locator('.outcome .then').textContent()) ?? '').trim();
    await shoot(closingTab, 'p19-ask-auto-close');
    await shootPhone(closingTab, 'p19b-ask-auto-close-phone');
    await closingTab.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
    await shoot(closingTab, 'p19c-ask-auto-close-dark');
    await closingTab.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' });
    await context.clock.resume();
    await context.clock.fastForward(AUTO_CLOSE_MS / 2);
    const isOpenBeforeDeadline = !closingTab.isClosed();
    const closed = closingTab.waitForEvent('close', { timeout: 5_000 });
    await context.clock.fastForward(AUTO_CLOSE_MS / 2 + 1_000);
    await closed;
    check(
      'a fresh ask tab counts down and auto-closes 10 seconds after approval',
      /^Closing this tab in (10|[1-9]) seconds?\.$/.test(countdownText) &&
        isOpenBeforeDeadline &&
        closingTab.isClosed(),
    );
  } finally {
    await context.clock.resume();
    if (!closingTab.isClosed()) await closingTab.close();
  }

  // 2. Navigating to another page cancels the 10-second auto-close.
  const second = makeAsk('rotate the partial worker key again');
  const navigatedTab = await openFreshTab(context, second.url);
  try {
    await navigatedTab.getByRole('button', { name: 'Approve secret change' }).click();
    await navigatedTab.getByRole('button', { name: 'Keep tab open' }).waitFor();
    await navigatedTab.getByRole('link', { name: 'All asks' }).click();
    await navigatedTab.getByRole('heading', { name: 'Asks', exact: true }).waitFor();
    await context.clock.fastForward(AUTO_CLOSE_MS + 5_000);
    check(
      'navigating away from the answered page cancels the 10-second auto-close',
      !navigatedTab.isClosed() && navigatedTab.url() === `${WEB}/orgs/acme/asks`,
    );
  } finally {
    if (!navigatedTab.isClosed()) await navigatedTab.close();
  }

  // 3. Keep tab open cancels in place, and opening an already-answered ask does not auto-close.
  const third = makeAsk('rotate the partial worker key once more');
  const keptTab = await openFreshTab(context, third.url);
  try {
    await keptTab.getByRole('button', { name: 'Approve secret change' }).click();
    await keptTab.getByRole('button', { name: 'Keep tab open' }).click();
    await keptTab.getByRole('button', { name: 'Keep tab open' }).waitFor({ state: 'detached' });
    await context.clock.fastForward(AUTO_CLOSE_MS + 5_000);
    check(
      'Keep tab open cancels the auto-close in place',
      !keptTab.isClosed() &&
        (await keptTab.getByRole('heading', { name: 'Ask answered' }).count()) === 1,
    );
  } finally {
    if (!keptTab.isClosed()) await keptTab.close();
  }

  const revisitTab = await openFreshTab(context, third.url);
  try {
    await revisitTab.getByRole('heading', { name: 'Ask answered' }).waitFor();
    await context.clock.fastForward(AUTO_CLOSE_MS + 5_000);
    check(
      'reopening an already-answered ask does not auto-close',
      !revisitTab.isClosed() &&
        (await revisitTab.getByRole('button', { name: 'Keep tab open' }).count()) === 0,
    );
  } finally {
    if (!revisitTab.isClosed()) await revisitTab.close();
  }
  // Re-sync the shared context clock to wall time so later drive checks see real timestamps.
  await context.clock.setSystemTime(Date.now());
};

/**
 * Every step type approved and rejected on the ask page, and what the terminal then reads. Leaves
 * the agent key it made and the env that loads with it for later steps.
 */
export const asks = async ({ context, laptop, page }: Pick<Run, 'context' | 'laptop' | 'page'>) => {
  await setUpTheWorker({ laptop, page });
  await rejectedDependency({ laptop, page });
  const { keyId, agentEnv } = await oneStep({ laptop, page });
  await waitsByDefault({ laptop, page });
  await changeTheKey({ laptop, page, keyId, agentEnv });
  await unverifiedValue({ laptop, page });
  await writtenSince({ laptop, page });
  await withdrawn({ laptop, page });
  await expired({ laptop, page });
  await skipItems({ laptop, page });
  await copyAndMove({ laptop, page });
  await autoClose({ context, laptop });
  await page.goto(`${WEB}/orgs/acme/asks`);
  await page.getByText('No asks waiting').waitFor();
  check('with nothing waiting, Asks shows its empty state', true);
  await shoot(page, 'p15-asks-empty');
  return { keyId };
};
