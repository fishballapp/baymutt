import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AUTO_CLOSE_SECONDS,
  type AutoClosePhase,
  CLOSE_SETTLE_MS,
  canAutoCloseWindow,
  startAutoClose,
} from './auto-close.ts';

afterEach(() => {
  vi.useRealTimers();
});

describe('canAutoCloseWindow', () => {
  it('allows single-entry tabs and refuses tabs with prior history', () => {
    expect(canAutoCloseWindow({ history: { length: 1 } })).toBe(true);
    expect(canAutoCloseWindow({ history: { length: 0 } })).toBe(true);
    expect(canAutoCloseWindow({ history: { length: 2 } })).toBe(false);
    expect(canAutoCloseWindow({ history: { length: 5 } })).toBe(false);
  });
});

describe('startAutoClose', () => {
  it('counts down every second, closes at the deadline, and clears if the tab stays open', () => {
    vi.useFakeTimers();
    const phases: Array<AutoClosePhase> = [];
    const close = vi.fn();

    const cancel = startAutoClose({ close, onPhase: phase => phases.push(phase) });

    expect(phases).toEqual([{ kind: 'counting', secondsLeft: AUTO_CLOSE_SECONDS }]);
    expect(close).not.toHaveBeenCalled();

    vi.advanceTimersByTime(9_000);
    expect(
      phases.map(phase => (phase.kind === 'counting' ? phase.secondsLeft : phase.kind)),
    ).toEqual([10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
    expect(close).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1_000);
    expect(close).toHaveBeenCalledTimes(1);
    expect(phases.at(-1)).toEqual({ kind: 'closing' });

    vi.advanceTimersByTime(CLOSE_SETTLE_MS - 1);
    expect(phases.at(-1)).toEqual({ kind: 'closing' });

    vi.advanceTimersByTime(1);
    expect(phases.at(-1)).toEqual({ kind: 'idle' });
    cancel();
  });

  it('cancels the countdown and never closes after navigation or Keep tab open', () => {
    vi.useFakeTimers();
    const phases: Array<AutoClosePhase> = [];
    const close = vi.fn();

    const cancel = startAutoClose({ close, onPhase: phase => phases.push(phase) });
    vi.advanceTimersByTime(4_000);
    cancel();

    const countBefore = phases.length;
    vi.advanceTimersByTime(20_000);
    expect(close).not.toHaveBeenCalled();
    expect(phases.length).toBe(countBefore);
  });

  it('does not schedule a settle fallback when close cancels the controller synchronously', () => {
    vi.useFakeTimers();
    const phases: Array<AutoClosePhase> = [];
    let cancel = () => {};

    cancel = startAutoClose({
      seconds: 2,
      close: () => cancel(),
      onPhase: phase => phases.push(phase),
    });

    vi.advanceTimersByTime(2_000);
    expect(phases.at(-1)).toEqual({ kind: 'closing' });

    vi.advanceTimersByTime(CLOSE_SETTLE_MS * 2);
    expect(phases.at(-1)).toEqual({ kind: 'closing' });
  });

  it('tracks the wall-clock deadline when background tab throttling delays a tick', () => {
    vi.useFakeTimers();
    let clock = 1_000;
    const phases: Array<AutoClosePhase> = [];
    const close = vi.fn();

    const cancel = startAutoClose({
      seconds: 10,
      now: () => clock,
      close,
      onPhase: phase => phases.push(phase),
    });

    // Background tab throttles the 1s timer so it fires 3.4s late: countdown jumps to 7s and
    // schedules the next tick for the remaining 600ms to realign with the whole-second boundary.
    clock += 3_400;
    vi.advanceTimersByTime(1_000);
    expect(phases.at(-1)).toEqual({ kind: 'counting', secondsLeft: 7 });

    // Laptop sleeps past the 10s deadline: the very next timer tick closes immediately.
    clock += 8_000;
    vi.advanceTimersByTime(600);
    expect(close).toHaveBeenCalledTimes(1);
    expect(phases.at(-1)).toEqual({ kind: 'closing' });
    cancel();
  });

  it('still clears to idle if close() throws', () => {
    vi.useFakeTimers();
    const phases: Array<AutoClosePhase> = [];

    const cancel = startAutoClose({
      seconds: 1,
      close: () => {
        throw new Error('blocked');
      },
      onPhase: phase => phases.push(phase),
    });

    vi.advanceTimersByTime(1_000);
    expect(phases.at(-1)).toEqual({ kind: 'closing' });
    vi.advanceTimersByTime(CLOSE_SETTLE_MS);
    expect(phases.at(-1)).toEqual({ kind: 'idle' });
    cancel();
  });
});
