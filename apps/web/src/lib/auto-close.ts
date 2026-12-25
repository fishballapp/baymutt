/** How long a finished decision outcome waits before closing a tab opened straight to it. */
export const AUTO_CLOSE_SECONDS = 10;

const SECOND_MS = 1_000;
/**
 * How long to wait after `window.close()` before treating the tab as kept open by the browser.
 * Chromium closes asynchronously over IPC; a browser that blocks `window.close()` leaves the page
 * alive past this beat, so the countdown clears rather than sitting at zero.
 */
export const CLOSE_SETTLE_MS = 500;

/**
 * Whether this tab was opened straight to this page (one history entry, as from a terminal link or
 * `window.open`). Chromium and WebKit permit `window.close()` on single-entry tabs, while a tab
 * with prior history (e.g. navigated from Asks) stays open.
 */
export const canAutoCloseWindow = (
  target: { readonly history: { readonly length: number } } = window,
): boolean => target.history.length <= 1;

export type AutoClosePhase =
  | { readonly kind: 'counting'; readonly secondsLeft: number }
  | { readonly kind: 'closing' }
  | { readonly kind: 'idle' };

/**
 * Starts a wall-clock countdown to `close()`, reporting each whole second left and cancelling
 * cleanly via the returned function. Computing from the deadline rather than counting ticks keeps
 * the close on time even when a background tab throttles timers.
 */
export const startAutoClose = ({
  seconds = AUTO_CLOSE_SECONDS,
  now = () => Date.now(),
  close = () => window.close(),
  onPhase,
}: {
  readonly seconds?: number;
  readonly now?: () => number;
  readonly close?: () => void;
  readonly onPhase: (phase: AutoClosePhase) => void;
}): (() => void) => {
  const deadline = now() + seconds * SECOND_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let isCancelled = false;

  const schedule = (fn: () => void, delayMs: number) => {
    timer = setTimeout(() => {
      timer = null;
      if (!isCancelled) fn();
    }, delayMs);
  };

  const step = () => {
    const remainingMs = deadline - now();
    if (remainingMs <= 0) {
      onPhase({ kind: 'closing' });
      if (isCancelled) return;
      try {
        close();
      } catch {
        // Browsers that disallow script-initiated close either ignore it or throw; fall through.
      }
      if (!isCancelled) schedule(() => onPhase({ kind: 'idle' }), CLOSE_SETTLE_MS);
      return;
    }
    const secondsLeft = Math.ceil(remainingMs / SECOND_MS);
    onPhase({ kind: 'counting', secondsLeft });
    if (isCancelled) return;
    const nextTickMs = remainingMs - (secondsLeft - 1) * SECOND_MS;
    schedule(step, nextTickMs);
  };

  step();

  return () => {
    isCancelled = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
};
