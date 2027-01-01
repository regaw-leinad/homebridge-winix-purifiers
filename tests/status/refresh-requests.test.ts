import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { RefreshRequests } from '../../src/status/refresh-requests';

const COOLDOWN_MS = 5 * 60 * 1000;

describe('RefreshRequests', () => {
  const refresh = vi.fn(async () => undefined);
  let requests: RefreshRequests;

  beforeEach(() => {
    vi.useFakeTimers();
    refresh.mockClear();
    requests = new RefreshRequests(COOLDOWN_MS);
  });

  afterEach(() => {
    requests.stop();
    vi.useRealTimers();
  });

  it('drops requests made before there is a refresh to run', () => {
    requests.request();
    requests.serve(refresh);

    expect(refresh).not.toHaveBeenCalled();
  });

  it('refreshes at once when asked', () => {
    requests.serve(refresh);
    requests.request();

    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('runs a burst of requests as one refresh now and one when the cooldown ends', async () => {
    requests.serve(refresh);
    requests.request();
    requests.request();
    requests.request();
    expect(refresh).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(COOLDOWN_MS);
    expect(refresh).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(COOLDOWN_MS);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('refreshes at once again after a quiet cooldown', async () => {
    requests.serve(refresh);
    requests.request();
    await vi.advanceTimersByTimeAsync(COOLDOWN_MS);

    requests.request();

    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('runs nothing after stop', async () => {
    requests.serve(refresh);
    requests.request();
    requests.request();
    requests.stop();

    await vi.advanceTimersByTimeAsync(COOLDOWN_MS);
    requests.request();

    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
