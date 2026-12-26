import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Airflow, DeviceStatus, Mode, Power, WinixClient } from 'winix-api';
import { DEFAULT_POLLING_SETTINGS, pollingSettings } from '../../src/status/polling-settings';
import { PollingStatusSource } from '../../src/status/polling-status-source';
import { StatusListener } from '../../src/status/status-source';

const mockLog = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any;

const INTERVAL_MS = DEFAULT_POLLING_SETTINGS.intervalMs;

const mockStatus: DeviceStatus = {
  power: Power.On,
  mode: Mode.Auto,
  airflow: Airflow.Low,
  filterHours: 1234,
  attributes: { A02: '1', A03: '01', A04: '01', A21: '1234' },
};

const newListener = () => ({ status: vi.fn(), reachable: vi.fn() }) satisfies StatusListener;

describe('PollingStatusSource', () => {
  const client = { getDeviceStatus: vi.fn() };
  let source: PollingStatusSource;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    client.getDeviceStatus.mockResolvedValue(mockStatus);
    source = new PollingStatusSource(client as unknown as WinixClient, { ...DEFAULT_POLLING_SETTINGS, intervalMs: INTERVAL_MS });
  });

  afterEach(async () => {
    await source.stop();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('reports itself available on start', async () => {
    const onAvailable = vi.fn();
    await source.start(onAvailable);

    expect(onAvailable).toHaveBeenCalledWith(true);
  });

  it('delivers the first status before watch resolves, then keeps polling', async () => {
    const listener = newListener();
    await source.watch('dev-1', listener, mockLog);
    expect(listener.status).toHaveBeenCalledTimes(1);
    expect(listener.status).toHaveBeenCalledWith(mockStatus);

    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(listener.status).toHaveBeenCalledTimes(2);
  });

  it('resolves watch and keeps trying when the first fetch fails', async () => {
    client.getDeviceStatus.mockRejectedValueOnce(new Error('offline'));
    const listener = newListener();
    await source.watch('dev-1', listener, mockLog);
    expect(listener.status).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(listener.status).toHaveBeenCalledTimes(1);
  });

  it('routes each status to its own device', async () => {
    const first = newListener();
    const second = newListener();
    await source.watch('dev-1', first, mockLog);
    await source.watch('dev-2', second, mockLog);

    expect(client.getDeviceStatus).toHaveBeenCalledWith('dev-1');
    expect(client.getDeviceStatus).toHaveBeenCalledWith('dev-2');
    expect(first.status).toHaveBeenCalledTimes(1);
    expect(second.status).toHaveBeenCalledTimes(1);
  });

  it('polls soon after a refresh', async () => {
    const listener = newListener();
    await source.watch('dev-1', listener, mockLog);

    source.refresh('dev-1');
    await vi.advanceTimersByTimeAsync(DEFAULT_POLLING_SETTINGS.refreshDelayMs);
    expect(listener.status).toHaveBeenCalledTimes(2);
  });

  it('ignores a refresh for a device it is not watching', () => {
    expect(() => source.refresh('unknown')).not.toThrow();
  });

  it('stops polling a device after unwatch', async () => {
    const listener = newListener();
    await source.watch('dev-1', listener, mockLog);

    source.unwatch('dev-1');
    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 3);
    expect(listener.status).toHaveBeenCalledTimes(1);
  });

  it('stops every device on stop', async () => {
    const listener = newListener();
    await source.watch('dev-1', listener, mockLog);

    await source.stop();
    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 3);
    expect(listener.status).toHaveBeenCalledTimes(1);
  });

  it('replaces the poller when a device is watched again', async () => {
    const first = newListener();
    const second = newListener();
    await source.watch('dev-1', first, mockLog);
    await source.watch('dev-1', second, mockLog);

    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(first.status).toHaveBeenCalledTimes(1);
    expect(second.status).toHaveBeenCalledTimes(2);
  });
});

describe('pollingSettings', () => {
  it('uses the configured interval', () => {
    const log = { info: vi.fn() };

    expect(pollingSettings({ pollIntervalSeconds: 300 }, log).intervalMs).toBe(300_000);
    expect(log.info).not.toHaveBeenCalled();
  });

  it('defaults to the minimum interval', () => {
    expect(pollingSettings({}, { info: vi.fn() }).intervalMs).toBe(DEFAULT_POLLING_SETTINGS.intervalMs);
  });

  it('raises an interval below the minimum and says so', () => {
    const log = { info: vi.fn() };

    expect(pollingSettings({ pollIntervalSeconds: 10 }, log).intervalMs).toBe(DEFAULT_POLLING_SETTINGS.intervalMs);
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('Poll interval raised from 10s'));
  });
});
