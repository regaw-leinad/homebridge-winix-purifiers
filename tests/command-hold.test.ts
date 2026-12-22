import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CommandHold } from '../src/command-hold';

interface Report {
  speed: string;
  mode: string;
  light: number;
}

const SETTLE_MS = 2500;

describe('CommandHold', () => {
  let hold: CommandHold<Report>;

  beforeEach(() => {
    vi.useFakeTimers();
    hold = new CommandHold<Report>(SETTLE_MS);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('passes a report through when nothing is held', () => {
    expect(hold.accept({ speed: 'low', light: 4 })).toEqual({ speed: 'low', light: 4 });
  });

  it('drops a value that contradicts a command still being sent', () => {
    hold.begin({ speed: 'high' });

    expect(hold.accept({ speed: 'low', mode: 'manual', light: 4 })).toEqual({ mode: 'manual', light: 4 });
  });

  it('keeps holding however long the command takes to send', () => {
    hold.begin({ speed: 'high' });
    vi.advanceTimersByTime(60_000);

    expect(hold.accept({ speed: 'low' })).toEqual({});
  });

  it('drops a contradicting value until the settle time has passed', () => {
    hold.begin({ speed: 'high' }).settle();

    vi.advanceTimersByTime(SETTLE_MS - 1);
    expect(hold.accept({ speed: 'low' })).toEqual({});

    vi.advanceTimersByTime(1);
    expect(hold.accept({ speed: 'low' })).toEqual({ speed: 'low' });
  });

  it('stops holding once a report confirms the command', () => {
    hold.begin({ speed: 'high' }).settle();

    expect(hold.accept({ speed: 'high' })).toEqual({ speed: 'high' });
    expect(hold.accept({ speed: 'low' })).toEqual({ speed: 'low' });
  });

  it('keeps holding when a report leaves the value out', () => {
    hold.begin({ speed: 'high' }).settle();

    expect(hold.accept({ light: 9 })).toEqual({ light: 9 });
    expect(hold.accept({ speed: 'low' })).toEqual({});
  });

  it('stops holding when the command is cancelled', () => {
    const held = hold.begin({ speed: 'high' });

    expect(held.cancel()).toBe(true);
    expect(hold.accept({ speed: 'low' })).toEqual({ speed: 'low' });
  });

  it('lets a newer command for the same value take over', () => {
    const first = hold.begin({ speed: 'high' });
    hold.begin({ speed: 'medium' });

    first.settle();
    vi.advanceTimersByTime(SETTLE_MS);
    expect(hold.accept({ speed: 'high' })).toEqual({});

    expect(first.cancel()).toBe(false);
    expect(hold.accept({ speed: 'low' })).toEqual({});
    expect(hold.accept({ speed: 'medium' })).toEqual({ speed: 'medium' });
  });
});
