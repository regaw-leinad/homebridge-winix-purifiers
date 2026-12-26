import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Power } from 'winix-api';
import { FailoverStatusSource } from '../../src/status/failover-status-source';
import { StatusListener, StatusSource } from '../../src/status/status-source';

const mockLog = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any;

const GRACE_MS = 120_000;
const STATUS = { power: Power.On };

class FakeSource implements StatusSource {
  availableAtStart = true;
  listeners = new Map<string, StatusListener>();
  setAvailable: (available: boolean) => void = () => undefined;

  constructor(readonly name: string) {
  }

  start = vi.fn(async (onAvailable: (available: boolean) => void) => {
    this.setAvailable = onAvailable;
    onAvailable(this.availableAtStart);
  });

  stop = vi.fn(async () => this.listeners.clear());

  watch = vi.fn(async (deviceId: string, listener: StatusListener) => {
    this.listeners.set(deviceId, listener);
  });

  unwatch = vi.fn((deviceId: string) => {
    this.listeners.delete(deviceId);
  });

  refresh = vi.fn();
}

const newListener = () => ({ status: vi.fn(), reachable: vi.fn() }) satisfies StatusListener;

describe('FailoverStatusSource', () => {
  const onAvailable = vi.fn();
  const onActive = vi.fn();
  let first: FakeSource;
  let second: FakeSource;
  let source: FailoverStatusSource;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    first = new FakeSource('first');
    second = new FakeSource('second');
    source = new FailoverStatusSource([first, second], { graceMs: GRACE_MS }, mockLog, onActive);
  });

  afterEach(async () => {
    await source.stop();
    vi.useRealTimers();
  });

  describe('when the first source works', () => {
    it('starts only the first source', async () => {
      await source.start(onAvailable);

      expect(first.start).toHaveBeenCalledTimes(1);
      expect(second.start).not.toHaveBeenCalled();
      expect(onAvailable).toHaveBeenCalledWith(true);
    });

    it('watches, refreshes and unwatches on the first source only', async () => {
      await source.start(onAvailable);
      const listener = newListener();

      await source.watch('dev-1', listener, mockLog);
      source.refresh('dev-1');
      source.unwatch('dev-1');

      expect(first.watch).toHaveBeenCalledWith('dev-1', expect.anything(), mockLog);
      expect(first.refresh).toHaveBeenCalledWith('dev-1');
      expect(first.unwatch).toHaveBeenCalledWith('dev-1');
      expect(second.watch).not.toHaveBeenCalled();
    });

    it('passes on what the first source delivers', async () => {
      await source.start(onAvailable);
      const listener = newListener();
      await source.watch('dev-1', listener, mockLog);

      first.listeners.get('dev-1')!.status(STATUS);
      first.listeners.get('dev-1')!.reachable(false);

      expect(listener.status).toHaveBeenCalledWith(STATUS);
      expect(listener.reachable).toHaveBeenCalledWith(false);
    });
  });

  describe('when the first source is down at start', () => {
    beforeEach(() => {
      first.availableAtStart = false;
    });

    it('starts the second source right away', async () => {
      await source.start(onAvailable);

      expect(second.start).toHaveBeenCalledTimes(1);
      expect(onAvailable).toHaveBeenCalledWith(true);
    });

    it('delivers from the second source and drops what the first one says', async () => {
      await source.start(onAvailable);
      const listener = newListener();
      await source.watch('dev-1', listener, mockLog);

      first.listeners.get('dev-1')!.reachable(false);
      expect(listener.reachable).not.toHaveBeenCalled();

      second.listeners.get('dev-1')!.status(STATUS);
      expect(listener.status).toHaveBeenCalledWith(STATUS);
    });

    it('refreshes on the second source', async () => {
      await source.start(onAvailable);

      source.refresh('dev-1');

      expect(second.refresh).toHaveBeenCalledWith('dev-1');
      expect(first.refresh).not.toHaveBeenCalled();
    });

    it('switches back and stops the second source when the first comes up', async () => {
      await source.start(onAvailable);
      const listener = newListener();
      await source.watch('dev-1', listener, mockLog);

      first.setAvailable(true);
      expect(second.stop).toHaveBeenCalledTimes(1);

      first.listeners.get('dev-1')!.status(STATUS);
      expect(listener.status).toHaveBeenCalledWith(STATUS);
    });
  });

  describe('when the first source goes down after working', () => {
    it('waits out the grace period before starting the second source', async () => {
      await source.start(onAvailable);
      await source.watch('dev-1', newListener(), mockLog);

      first.setAvailable(false);
      await vi.advanceTimersByTimeAsync(GRACE_MS - 1);
      expect(second.start).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(second.start).toHaveBeenCalledTimes(1);
      expect(second.watch).toHaveBeenCalledWith('dev-1', expect.anything(), mockLog);
    });

    it('never starts the second source when the first recovers within the grace period', async () => {
      await source.start(onAvailable);

      first.setAvailable(false);
      await vi.advanceTimersByTimeAsync(GRACE_MS - 1);
      first.setAvailable(true);
      await vi.advanceTimersByTimeAsync(GRACE_MS);

      expect(second.start).not.toHaveBeenCalled();
    });

    it('reports itself unavailable during the grace period and available once the second source runs', async () => {
      await source.start(onAvailable);

      first.setAvailable(false);
      expect(onAvailable).toHaveBeenLastCalledWith(false);

      await vi.advanceTimersByTimeAsync(GRACE_MS);
      expect(onAvailable).toHaveBeenLastCalledWith(true);
    });

    it('says which source is in use as it changes, and that none is during the grace period', async () => {
      await source.start(onAvailable);
      expect(onActive.mock.calls).toEqual([['first']]);

      first.setAvailable(false);
      await vi.advanceTimersByTimeAsync(GRACE_MS);
      first.setAvailable(true);

      expect(onActive.mock.calls).toEqual([['first'], [undefined], ['second'], ['first']]);
    });

    it('can fail over again after switching back', async () => {
      await source.start(onAvailable);
      first.setAvailable(false);
      await vi.advanceTimersByTimeAsync(GRACE_MS);
      first.setAvailable(true);

      first.setAvailable(false);
      await vi.advanceTimersByTimeAsync(GRACE_MS);

      expect(second.start).toHaveBeenCalledTimes(2);
    });
  });

  it('falls through to a third source when the first two are down at start', async () => {
    const third = new FakeSource('third');
    first.availableAtStart = false;
    second.availableAtStart = false;
    source = new FailoverStatusSource([first, second, third], { graceMs: GRACE_MS }, mockLog, onActive);

    await source.start(onAvailable);
    const listener = newListener();
    await source.watch('dev-1', listener, mockLog);
    third.listeners.get('dev-1')!.status(STATUS);

    expect(third.start).toHaveBeenCalledTimes(1);
    expect(listener.status).toHaveBeenCalledWith(STATUS);
  });

  it('stops every running source on stop', async () => {
    first.availableAtStart = false;
    await source.start(onAvailable);

    await source.stop();

    expect(first.stop).toHaveBeenCalledTimes(1);
    expect(second.stop).toHaveBeenCalledTimes(1);
  });
});
