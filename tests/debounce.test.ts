import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { debounce } from '../src/debounce';

describe('debounce', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('invokes the wrapped function once with the latest value', async () => {
    const fn = vi.fn().mockResolvedValue(undefined);
    const debounced = debounce(fn, 500, vi.fn());

    await debounced(25);
    await debounced(50);
    await debounced(75);
    await vi.advanceTimersByTimeAsync(500);

    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledWith(75);
  });

  it('does not invoke before the delay elapses', async () => {
    const fn = vi.fn().mockResolvedValue(undefined);
    const debounced = debounce(fn, 500, vi.fn());

    await debounced(25);
    await vi.advanceTimersByTimeAsync(499);

    expect(fn).not.toHaveBeenCalled();
  });

  it('returns before the wrapped function settles', async () => {
    const fn = vi.fn().mockReturnValue(new Promise<void>(() => undefined));
    const debounced = debounce(fn, 500, vi.fn());

    await expect(debounced(75)).resolves.toBeUndefined();
  });

  // Regression: the old implementation dropped this rejection, and Homebridge stops on an unhandled one.
  it('routes a rejection to onError once per batch', async () => {
    const error = new Error('rate limited');
    const onError = vi.fn();
    const debounced = debounce(vi.fn().mockRejectedValue(error), 500, onError);

    await debounced(25);
    await debounced(50);
    await debounced(75);
    await vi.advanceTimersByTimeAsync(500);

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(error);
  });

  it('starts a fresh batch after one fires', async () => {
    const fn = vi.fn().mockResolvedValue(undefined);
    const debounced = debounce(fn, 500, vi.fn());

    await debounced(25);
    await vi.advanceTimersByTimeAsync(500);
    await debounced(75);
    await vi.advanceTimersByTimeAsync(500);

    expect(fn).toHaveBeenNthCalledWith(1, 25);
    expect(fn).toHaveBeenNthCalledWith(2, 75);
  });
});
