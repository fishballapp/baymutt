// What the page does beyond its markup: the example ask can be answered, the agent beside it reacts,
// and a command can be copied. Nothing is sent or stored. Until this has run, the markup shows
// the whole ask and no control (`.l-static`, `.l-live`), so a page without it has none that is dead.

import {
  ENDS,
  type End,
  isEnd,
  PROPOSED_BYTES,
  type PreviewStep,
  SAMPLE_PASTE,
  STEP_IDS,
  STEPS,
  type StepId,
} from '../preview-ask.ts';

type Decision = 'approved' | 'rejected';
type Answer = {
  status: 'pending' | Decision;
  /** Null while the note field is closed. */
  note: string | null;
  end: End | null;
};

const MAX_NOTE_BYTES = 2048;
const REVEAL_MS = 30_000;
const COPIED_MS = 2000;

const find = <T extends Element>(root: ParentNode, selector: string, type: new () => T): T => {
  const found = root.querySelector(selector);
  if (!(found instanceof type)) throw new Error(`The page has no ${selector}`);
  return found;
};

const el = (tag: string, className: string, ...children: (Node | string)[]) => {
  const node = document.createElement(tag);
  if (className !== '') node.className = className;
  node.append(...children);
  return node;
};
const address = (path: string) => el('span', 'code addr', el('span', 'org', 'acme/'), path);
const code = (text: string) => el('span', 'code', text);

/** Turns a ToggleButton to its other face. */
const turn = (button: HTMLElement, isOn: boolean, label: string, tooltip: string) => {
  button.toggleAttribute('data-on', isOn);
  button.setAttribute('aria-label', label);
  button.nextElementSibling?.replaceChildren(tooltip);
};

const preview = find(document, '.l-try', HTMLElement);
const resetBar = find(preview, '.l-trybar [data-reset]', HTMLElement);
const deciding = find(preview, '[data-deciding]', HTMLElement);
const answered = find(preview, '[data-answered]', HTMLElement);
const answeredTitle = find(answered, 'h3', HTMLElement);
const answeredSentence = find(answered, '[data-sentence]', HTMLElement);
const answeredOutline = find(answered, '.outline', HTMLElement);
const agentNow = find(preview, '[data-now]', HTMLElement);
const agentNext = find(preview, '[data-next]', HTMLElement);
const log = find(preview, '[data-log]', HTMLElement);
const outlineItems = [...deciding.querySelectorAll<HTMLAnchorElement>('.outline-item')];

const freshAnswer = ({ ends }: PreviewStep): Answer => ({
  status: 'pending',
  note: null,
  end: ends?.asked ?? null,
});

const steps = STEP_IDS.map((id, index) => {
  const spec: PreviewStep = STEPS[id];
  const section = find(deciding, `[data-step="${id}"]`, HTMLElement);
  const outlineItem = outlineItems[index];
  if (outlineItem === undefined) throw new Error(`The outline has no step ${index + 1}`);
  return {
    id,
    index,
    spec,
    answer: freshAnswer(spec),
    section,
    outlineItem,
    outlineWord: find(outlineItem, '.outline-word', HTMLElement),
    heading: find(section, '.step-title', HTMLElement),
    pending: find(section, '[data-pending]', HTMLElement),
    makes: find(section, '.makes', HTMLElement),
    warn: section.querySelector<HTMLElement>('.warnline'),
    after: section.querySelector<HTMLElement>('.then'),
    select: section.querySelector('select'),
    made: section.querySelector('[data-made]'),
    approve: find(section, '[data-approve]', HTMLButtonElement),
    reject: find(section, '[data-reject]', HTMLButtonElement),
    addNote: find(section, '[data-add-note]', HTMLButtonElement),
    note: find(section, '[data-note]', HTMLElement),
    noteInput: find(section, '[data-note] input', HTMLInputElement),
    noteHint: find(section, '[data-note] .hint', HTMLElement),
    noteError: find(section, '[data-note] .error', HTMLElement),
    status: find(section, '.step-status', HTMLElement),
    said: find(section, '.step-said', HTMLElement),
  };
});
type Step = (typeof steps)[number];

const stepOf = (id: StepId): Step => {
  const step = steps.find(each => each.id === id);
  if (step === undefined) throw new Error(`The example ask has no ${id} step`);
  return step;
};
const first = stepOf('environments');
const secrets = stepOf('secrets');

const proposed = {
  mask: find(secrets.section, '[data-proposed] .mask', HTMLElement),
  size: find(secrets.section, '[data-proposed] [data-size]', HTMLElement),
  button: find(secrets.section, '[data-reveal]', HTMLButtonElement),
  value: find(secrets.section, '[data-proposed] .secret-value', HTMLElement),
};
const paste = {
  input: find(secrets.section, '[data-paste] input', HTMLInputElement),
  foot: find(secrets.section, '[data-paste] .paste-foot', HTMLElement),
  fill: find(secrets.section, '[data-fill]', HTMLButtonElement),
};

let shown: Step = first;
let isRevealed = false;
let hasSample = false;
let hideTimer: ReturnType<typeof setTimeout> | undefined;

const isPending = ({ answer }: Step) => answer.status === 'pending';
/** It names what step 1 creates, and step 1 is not answered yet. */
const isWaiting = ({ spec }: Step) => spec.isAfterFirst && isPending(first);
/** Step 1 was rejected, so what it names will not exist: rejecting it is all that is left. */
const isBlocked = (step: Step) =>
  isPending(step) && step.spec.isAfterFirst && first.answer.status === 'rejected';
const noteBytes = ({ answer }: Step) => new TextEncoder().encode(answer.note ?? '').length;
const isUntouched = () =>
  !isRevealed &&
  !hasSample &&
  steps.every(
    ({ answer, spec }) =>
      answer.status === 'pending' &&
      answer.note === null &&
      answer.end === (spec.ends?.asked ?? null),
  );

/** Where focus goes after a step is answered, as on the real page: the next one that can be. */
const nextAfter = ({ index }: Step): Step | undefined => {
  const open = steps.filter(step => isPending(step) && !isWaiting(step));
  return open.find(step => step.index > index) ?? open[0];
};

const outlineWord = (step: Step): Node | string => {
  if (!isPending(step)) return step.answer.status;
  if (isBlocked(step)) return el('span', 'warn', 'reject only');
  return isWaiting(step) ? 'waits for step 1' : '';
};

/** Why Approve is closed, or what stays after it. */
const afterWords = (step: Step): (Node | string)[] => {
  if (isBlocked(step)) return [];
  if (step.id === 'secrets' && !hasSample) {
    return [
      isWaiting(step)
        ? 'You can approve when step 1 is approved and the value is pasted.'
        : 'You can approve when the value is pasted.',
    ];
  }
  if (isWaiting(step)) {
    return ['You can approve when step 1 creates ', address('billing/staging'), '.'];
  }
  if (step.answer.end === null) return [];
  const never = step.answer.end === 'never' ? ' This key never expires.' : '';
  return [
    step.id === 'change'
      ? `The key can read the added environments until it ends.${never} Rejecting leaves the key exactly as it is.`
      : `The key can read these environments until it ends. A value already read cannot be unread.${never}`,
  ];
};

/** What the agent does with each answer. `ends` is the key's end as a sentence. */
const RESULTS: Record<StepId, Record<Decision, (ends: string) => (Node | string)[]>> = {
  environments: {
    approved: () => [
      address('billing/staging'),
      ' created, ',
      address('billing/legacy'),
      ' restored, and ',
      address('billing/scratch'),
      ' moved to the 30-day bin.',
    ],
    rejected: () => ['Your agent reads your decision. Steps 2 and 3 can no longer run.'],
  },
  secrets: {
    approved: () => ['6 secret changes made. The new values were sealed in your browser.'],
    rejected: () => ['No secrets changed.'],
  },
  agentKey: {
    approved: ends => [`Decision verified. The key is in a local key file, read-only. ${ends}`],
    rejected: () => ['No agent key issued.'],
  },
  serviceAccount: {
    approved: ends => [
      'Decision verified. The key was piped straight into ',
      code('gh secret set BAYMUTT_KEY -R acme/billing'),
      ` and never printed. ${ends}`,
    ],
    rejected: () => ['The command never ran, and no service account key was issued.'],
  },
  change: {
    approved: ends => [
      'Decision verified. The agent key App deploy now reads ',
      address('billing/production'),
      ' and gave back ',
      address('app/preview'),
      `. ${ends} The same key file keeps working.`,
    ],
    rejected: () => ['App deploy stays as it is.'],
  },
};

/** The agent's headline and the line under it. */
const agentWords = (): { readonly now: string; readonly next: string } => {
  const left = steps.filter(isPending).length;
  const approved = steps.filter(({ answer }) => answer.status === 'approved').length;
  if (left > 0) {
    const next = 'Each decision reaches your computer within seconds.';
    if (left === steps.length) return { now: `Waiting for ${left} steps`, next };
    return { now: `Waiting for ${left} more ${left === 1 ? 'step' : 'steps'}`, next };
  }
  if (approved === steps.length) {
    return {
      now: 'Carrying on by itself',
      next: 'All 5 steps approved. The waiting command finishes and your agent carries on. You can close the tab.',
    };
  }
  if (approved > 0) {
    return {
      now: 'Decisions received',
      next: 'Your agent has your decisions and can act on what you approved. You can close the tab.',
    };
  }
  return {
    now: 'Reading your decisions',
    next: 'All 5 steps rejected. Nothing changed in your store. You can close the tab.',
  };
};

const renderStep = (step: Step) => {
  const { answer } = step;
  const isBlockedNow = isBlocked(step);
  const bytes = noteBytes(step);
  const isNoteTooLong = bytes > MAX_NOTE_BYTES;

  step.outlineItem.ariaCurrent = step === shown ? 'step' : null;
  step.outlineWord.replaceChildren(outlineWord(step));

  step.section.hidden = step !== shown;
  step.pending.hidden = !isPending(step);
  step.makes.hidden = isBlockedNow;
  if (step.warn !== null) step.warn.hidden = !isBlockedNow;
  if (step.after !== null) {
    const words = afterWords(step);
    const hasAfter = words.length > 0;
    step.after.hidden = !hasAfter;
    step.after.replaceChildren(...words);
    if (hasAfter && step.after.id !== '') {
      step.approve.setAttribute('aria-describedby', step.after.id);
    } else {
      step.approve.removeAttribute('aria-describedby');
    }
  }
  if (step.select !== null && answer.end !== null) {
    step.select.disabled = isBlockedNow;
    step.select.value = answer.end;
  }
  step.made?.replaceChildren(
    { pending: 'step 1 creates it', approved: '', rejected: 'step 1 was rejected' }[
      first.answer.status
    ],
  );

  step.approve.hidden = isBlockedNow;
  step.approve.disabled = isNoteTooLong || isWaiting(step) || (step.id === 'secrets' && !hasSample);
  step.reject.disabled = isNoteTooLong;
  step.addNote.hidden = answer.note !== null;
  step.note.hidden = answer.note === null;
  if (step.noteInput.value !== (answer.note ?? '')) step.noteInput.value = answer.note ?? '';
  step.noteInput.setAttribute('aria-invalid', String(isNoteTooLong));
  step.noteInput.setAttribute(
    'aria-describedby',
    isNoteTooLong ? step.noteError.id : step.noteHint.id,
  );
  step.noteHint.hidden = isNoteTooLong;
  step.noteError.hidden = !isNoteTooLong;
  step.noteError.textContent = isNoteTooLong
    ? `The note can be at most ${MAX_NOTE_BYTES.toLocaleString('en')} bytes; this is ${bytes.toLocaleString('en')} bytes.`
    : '';

  step.status.hidden = isPending(step);
  step.status.replaceChildren(
    el('b', '', answer.status === 'approved' ? 'Approved' : 'Rejected'),
    ' just now.',
    answer.status === 'approved' && answer.end !== null
      ? ` The key ${ENDS[answer.end].words}.`
      : '',
  );
  step.said.hidden = isPending(step) || !answer.note;
  step.said.textContent = answer.note ? `Your note: “${answer.note}”` : '';
};

/** Step 2's two value lines: shown and filled while it waits, words once it is answered. */
const renderValues = () => {
  const isOpen = isPending(secrets);
  proposed.mask.hidden = !isOpen || isRevealed;
  proposed.value.hidden = !isRevealed;
  proposed.size.textContent = isOpen ? `${PROPOSED_BYTES} B` : 'proposed value';
  turn(
    proposed.button,
    isRevealed,
    `${isRevealed ? 'Hide' : 'Reveal'} proposed value for SENTRY_DSN`,
    isRevealed ? 'Hide' : 'Reveal',
  );
  if (proposed.button.parentElement !== null) proposed.button.parentElement.hidden = !isOpen;

  paste.input.hidden = !isOpen;
  paste.input.disabled = isBlocked(secrets);
  paste.input.value = hasSample ? SAMPLE_PASTE : '';
  paste.foot.hidden = !isOpen;
  paste.fill.hidden = isBlocked(secrets);
  paste.fill.textContent = hasSample ? 'Clear sample' : 'Fill sample';
};

const renderAnswered = () => {
  answeredSentence.textContent = steps.some(({ answer }) => answer.status === 'approved')
    ? 'Work laptop can see your decisions. Each approved step has taken effect.'
    : 'Work laptop can see your decisions.';
  answeredOutline.replaceChildren(
    ...steps.map(({ index, spec, answer }) =>
      el(
        'li',
        '',
        el(
          'span',
          'outline-item',
          el('span', 'num', String(index + 1)),
          el('span', 't', spec.title),
          el('span', 'outline-word t-small', answer.status),
        ),
        ...(answer.note ? [el('p', 'step-said', `Your note: “${answer.note}”`)] : []),
      ),
    ),
  );
};

const render = () => {
  const isDone = !steps.some(isPending);
  deciding.hidden = isDone;
  answered.hidden = !isDone;
  resetBar.toggleAttribute('data-off', isDone || isUntouched());
  steps.forEach(renderStep);
  renderValues();
  if (isDone) renderAnswered();
  const { now, next } = agentWords();
  agentNow.textContent = now;
  agentNext.textContent = next;
};

const isPhone = matchMedia('(max-width: 59.99rem)');
const isStill = matchMedia('(prefers-reduced-motion: reduce)');

/** Focuses a heading, scrolling only when it is out of view or too low to leave its step room. */
const goTo = (heading: HTMLElement) => {
  heading.focus({ preventScroll: true });
  const { top, bottom } = heading.getBoundingClientRect();
  if (top >= 0 && bottom <= innerHeight * (isPhone.matches ? 0.35 : 0.8)) return;
  heading.scrollIntoView({ block: 'start', behavior: isStill.matches ? 'auto' : 'smooth' });
};

const setRevealed = (isShown: boolean) => {
  clearTimeout(hideTimer);
  isRevealed = isShown;
  if (!isShown) return;
  hideTimer = setTimeout(() => {
    setRevealed(false);
    render();
  }, REVEAL_MS);
};

const open = (step: Step) => {
  // Leaving the step masks its value, as the real page does.
  if (step !== secrets) setRevealed(false);
  shown = step;
  render();
  goTo(step.heading);
};

const recordInLog = ({ id, index, answer }: Step, decision: Decision) => {
  const ends = answer.end === null ? '' : `It ${ENDS[answer.end].words}.`;
  const place = el('span', 'num', String(index + 1));
  place.setAttribute('aria-hidden', 'true');
  log.append(
    el(
      'li',
      'just-written',
      place,
      el(
        'div',
        '',
        el('span', 'visually-hidden', `Step ${index + 1} `),
        el('b', '', decision === 'approved' ? 'Approved.' : 'Rejected.'),
        ' ',
        ...RESULTS[id][decision](ends),
        ...(answer.note ? [el('p', 'said', `Note opened on your computer: “${answer.note}”`)] : []),
      ),
    ),
  );
};

const decide = (step: Step, decision: Decision) => {
  step.answer.status = decision;
  recordInLog(step, decision);
  const next = nextAfter(step);
  if (next !== undefined) {
    open(next);
    return;
  }
  setRevealed(false);
  render();
  goTo(answeredTitle);
};

for (const step of steps) {
  step.outlineItem.addEventListener('click', event => {
    event.preventDefault();
    open(step);
  });
  step.approve.addEventListener('click', () => decide(step, 'approved'));
  step.reject.addEventListener('click', () => decide(step, 'rejected'));
  step.addNote.addEventListener('click', () => {
    step.answer.note = '';
    render();
    step.noteInput.focus();
  });
  step.noteInput.addEventListener('input', () => {
    step.answer.note = step.noteInput.value;
    render();
  });
  step.select?.addEventListener('change', ({ currentTarget }) => {
    if (!(currentTarget instanceof HTMLSelectElement) || !isEnd(currentTarget.value)) return;
    step.answer.end = currentTarget.value;
    render();
  });
}

proposed.button.addEventListener('click', () => {
  setRevealed(!isRevealed);
  render();
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'hidden' || !isRevealed) return;
  setRevealed(false);
  render();
});
paste.fill.addEventListener('click', () => {
  hasSample = !hasSample;
  render();
});

for (const button of preview.querySelectorAll('[data-reset]')) {
  button.addEventListener('click', () => {
    for (const step of steps) step.answer = freshAnswer(step.spec);
    hasSample = false;
    log.replaceChildren();
    open(first);
  });
}

const copied = find(document, '[data-copied]', HTMLElement);
let statusTimer: ReturnType<typeof setTimeout> | undefined;
const announceCopy = (message: string) => {
  clearTimeout(statusTimer);
  copied.textContent = '';
  queueMicrotask(() => {
    copied.textContent = message;
  });
  statusTimer = setTimeout(() => {
    copied.textContent = '';
  }, COPIED_MS);
};
for (const button of document.querySelectorAll<HTMLButtonElement>('[data-copy]')) {
  const command = button.dataset.copy ?? '';
  const show = (isCopied: boolean) => {
    turn(button, isCopied, `Copy ${command}`, isCopied ? 'Copied' : 'Copy');
    button.classList.toggle('copied', isCopied);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(command);
    } catch {
      clearTimeout(timer);
      show(false);
      announceCopy('Could not copy. Select the command instead.');
      return;
    }
    show(true);
    announceCopy('Command copied');
    clearTimeout(timer);
    timer = setTimeout(() => show(false), COPIED_MS);
  });
}

render();
// Last: until this is set, the page is the whole ask with no control.
document.documentElement.dataset.preview = 'ready';
