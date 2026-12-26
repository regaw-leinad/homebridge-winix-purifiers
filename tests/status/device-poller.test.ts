import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  Airflow, AirQuality, DeviceStatus, Mode, NoDataError, Plasmawave, Power,
  RateLimitError, UpstreamUnavailableError, WinixClient,
} from 'winix-api';
import { Device } from '../../src/device';
import { DevicePoller } from '../../src/status/device-poller';
import { DEFAULT_POLLING_SETTINGS, earlyReadsPerWindow } from '../../src/status/polling-settings';

const mockLog = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
} as any;

const DEVICE_ID = 'test-device-123';
const POLL_INTERVAL_MS = 30000;

const mockStatus: DeviceStatus = {
  power: Power.On,
  mode: Mode.Auto,
  airflow: Airflow.Low,
  airQuality: AirQuality.Good,
  plasmawave: Plasmawave.On,
  ambientLight: 150,
  filterHours: 1234,
  attributes: { A02: '1', A03: '01', A04: '01', A05: '01', A07: '1', A21: '1234', S07: '1.0', S08: '92', S14: '150' },
};

describe('DevicePoller', () => {
  const client = { getDeviceStatus: vi.fn(), setPower: vi.fn(), setPlasmawave: vi.fn() };
  const onStatus = vi.fn();
  let device: Device;
  let poller: DevicePoller;
  let pollers: DevicePoller[];

  function newPoller(intervalMs = POLL_INTERVAL_MS): DevicePoller {
    const created = new DevicePoller(
      DEVICE_ID,
      client as unknown as WinixClient,
      { ...DEFAULT_POLLING_SETTINGS, intervalMs },
      {
        status: status => {
          device.apply(status);
          onStatus();
        },
        reachable: reachable => device.setReachable(reachable),
      },
      mockLog,
    );
    pollers.push(created);
    return created;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    pollers = [];
    device = new Device(DEVICE_ID, mockLog, client as unknown as WinixClient, { changed: vi.fn(), check: vi.fn() });
    poller = newPoller();
  });

  afterEach(() => {
    pollers.forEach(p => p.stop());
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe('initialFetch', () => {
    it('should deliver the status on success', async () => {
      client.getDeviceStatus.mockResolvedValue(mockStatus);
      await poller.initialFetch();

      expect(onStatus).toHaveBeenCalledTimes(1);
      expect(device.hasData()).toBe(true);
      expect(device.getFilterHours()).toBe(1234);
    });

    it('should deliver nothing on failure', async () => {
      client.getDeviceStatus.mockRejectedValue(new Error('network error'));
      await poller.initialFetch();

      expect(onStatus).not.toHaveBeenCalled();
      expect(device.hasData()).toBe(false);
      expect(mockLog.warn).toHaveBeenCalled();
    });
  });

  describe('polling', () => {
    it('should poll on interval and deliver each status', async () => {
      client.getDeviceStatus.mockResolvedValue(mockStatus);

      poller.start();

      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
      expect(client.getDeviceStatus).toHaveBeenCalledWith(DEVICE_ID);
      expect(onStatus).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
      expect(onStatus).toHaveBeenCalledTimes(2);
    });

    it('should use exponential backoff on failure', async () => {
      client.getDeviceStatus.mockRejectedValue(new Error('offline'));

      poller.start();

      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
      expect(onStatus).not.toHaveBeenCalled();
      expect(mockLog.error).toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(60000);
      expect(client.getDeviceStatus).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(120000);
      expect(client.getDeviceStatus).toHaveBeenCalledTimes(3);
    });

    it('should keep last known state on poll failure', async () => {
      client.getDeviceStatus.mockResolvedValue(mockStatus);
      await poller.initialFetch();

      client.getDeviceStatus.mockRejectedValue(new Error('offline'));
      poller.start();
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);

      expect(device.getPower()).toBe(Power.On);
      expect(device.getMode()).toBe(Mode.Auto);
    });

    it('should report unreachable after consecutive failures', async () => {
      client.getDeviceStatus.mockResolvedValue(mockStatus);
      await poller.initialFetch();
      expect(device.isReachable()).toBe(true);

      client.getDeviceStatus.mockRejectedValue(new Error('offline'));
      poller.start();

      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
      expect(device.isReachable()).toBe(true);

      await vi.advanceTimersByTimeAsync(60000);
      expect(device.isReachable()).toBe(true);

      await vi.advanceTimersByTimeAsync(120000);
      expect(device.isReachable()).toBe(false);
    });

    it('should become reachable again after recovery', async () => {
      client.getDeviceStatus.mockResolvedValue(mockStatus);
      await poller.initialFetch();

      client.getDeviceStatus.mockRejectedValue(new Error('offline'));
      poller.start();

      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
      await vi.advanceTimersByTimeAsync(60000);
      await vi.advanceTimersByTimeAsync(120000);
      expect(device.isReachable()).toBe(false);

      client.getDeviceStatus.mockResolvedValue(mockStatus);
      await vi.advanceTimersByTimeAsync(240000);
      expect(device.isReachable()).toBe(true);
    });

    it('should reset backoff after successful poll', async () => {
      client.getDeviceStatus.mockRejectedValue(new Error('offline'));
      poller.start();
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);

      client.getDeviceStatus.mockResolvedValue(mockStatus);
      await vi.advanceTimersByTimeAsync(60000);
      expect(onStatus).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
      expect(onStatus).toHaveBeenCalledTimes(2);
    });

    it('should deliver changed values across polls', async () => {
      client.getDeviceStatus.mockResolvedValue({ ...mockStatus, airQuality: AirQuality.Fair });
      poller.start();
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
      expect(device.getAirQuality()).toBe(AirQuality.Fair);

      client.getDeviceStatus.mockResolvedValue({ ...mockStatus, airQuality: AirQuality.Poor });
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
      expect(device.getAirQuality()).toBe(AirQuality.Poor);
    });
  });

  describe('refresh', () => {
    const REGULAR_MS = DEFAULT_POLLING_SETTINGS.intervalMs;
    const EARLY_MS = DEFAULT_POLLING_SETTINGS.refreshDelayMs;

    beforeEach(async () => {
      vi.spyOn(Math, 'random').mockReturnValue(0.999);
      client.getDeviceStatus.mockResolvedValue(mockStatus);
      poller = newPoller(REGULAR_MS);
      await poller.initialFetch();
      poller.start();
      client.getDeviceStatus.mockClear();
    });

    it('should poll after the refresh delay', async () => {
      poller.refresh();
      await vi.advanceTimersByTimeAsync(EARLY_MS - 1);
      expect(client.getDeviceStatus).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(client.getDeviceStatus).toHaveBeenCalledTimes(1);
    });

    it('should wait a full interval for the next regular poll after an early one', async () => {
      poller.refresh();
      await vi.advanceTimersByTimeAsync(EARLY_MS);

      await vi.advanceTimersByTimeAsync(REGULAR_MS - 1);
      expect(client.getDeviceStatus).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);
      expect(client.getDeviceStatus).toHaveBeenCalledTimes(2);
    });

    it('should leave a second refresh soon after to the regular poll', async () => {
      poller.refresh();
      await vi.advanceTimersByTimeAsync(EARLY_MS);

      poller.refresh();
      await vi.advanceTimersByTimeAsync(EARLY_MS);
      expect(client.getDeviceStatus).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(REGULAR_MS);
      expect(client.getDeviceStatus).toHaveBeenCalledTimes(2);
    });

    it('should count refreshes that arrive together as one', async () => {
      poller.refresh();
      await vi.advanceTimersByTimeAsync(1000);
      poller.refresh();

      await vi.advanceTimersByTimeAsync(EARLY_MS - 1000);
      expect(client.getDeviceStatus).toHaveBeenCalledTimes(1);
    });

    it('should stay under the limit and keep regular polls on time when refreshed every few seconds', async () => {
      const polledAt: number[] = [];
      client.getDeviceStatus.mockImplementation(async () => {
        polledAt.push(Date.now());
        return mockStatus;
      });

      for (let second = 0; second < 1800; second += 10) {
        poller.refresh();
        await vi.advanceTimersByTimeAsync(10_000);
      }

      const { windowMs, requestsPerWindow } = DEFAULT_POLLING_SETTINGS;
      const busiest = Math.max(...polledAt.map(start => polledAt.filter(at => at >= start && at < start + windowMs).length));
      expect(busiest).toBeLessThanOrEqual(requestsPerWindow);
      const longestGap = Math.max(...polledAt.slice(1).map((at, index) => at - polledAt[index]));
      expect(longestGap).toBeLessThanOrEqual(REGULAR_MS);
    });

    it('should still read early when asked while a poll is in flight', async () => {
      let finish: (status: DeviceStatus) => void = () => undefined;
      client.getDeviceStatus.mockReturnValueOnce(new Promise<DeviceStatus>(resolve => finish = resolve));
      await vi.advanceTimersByTimeAsync(REGULAR_MS);
      expect(client.getDeviceStatus).toHaveBeenCalledTimes(1);

      poller.refresh();
      finish(mockStatus);
      await vi.advanceTimersByTimeAsync(EARLY_MS);

      expect(client.getDeviceStatus).toHaveBeenCalledTimes(2);
    });

    it.each([
      [90, 1], [120, 3], [300, 6], [600, 7], [3600, 7], [60, 0],
    ])('should leave room for early reads after regular polls every %i seconds: %i', (seconds, early) => {
      expect(earlyReadsPerWindow({ ...DEFAULT_POLLING_SETTINGS, intervalMs: seconds * 1000 })).toBe(early);
    });
  });

  describe('stop', () => {
    it('should stop the poll timer', async () => {
      client.getDeviceStatus.mockResolvedValue(mockStatus);
      poller.start();

      poller.stop();
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 3);
      expect(onStatus).not.toHaveBeenCalled();
    });

    it('should not schedule another poll when stopped mid-request', async () => {
      let finish: (status: DeviceStatus) => void = () => undefined;
      client.getDeviceStatus.mockReturnValue(new Promise<DeviceStatus>(resolve => finish = resolve));
      poller.start();
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);

      poller.stop();
      finish(mockStatus);
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 3);

      expect(client.getDeviceStatus).toHaveBeenCalledTimes(1);
    });
  });

  describe('rate limiting', () => {
    it('should stay reachable through repeated RateLimitErrors', async () => {
      client.getDeviceStatus.mockResolvedValue(mockStatus);
      await poller.initialFetch();
      expect(device.isReachable()).toBe(true);

      client.getDeviceStatus.mockRejectedValue(new RateLimitError());
      poller.start();

      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);

      expect(device.isReachable()).toBe(true);
      expect(mockLog.warn).toHaveBeenCalledWith(expect.stringContaining('rate limited'));
    });

    it('should not poll again until Retry-After plus a margin has passed', async () => {
      vi.spyOn(Math, 'random').mockReturnValue(0);
      client.getDeviceStatus.mockResolvedValue(mockStatus);
      await poller.initialFetch();

      client.getDeviceStatus.mockRejectedValueOnce(new RateLimitError(600_000));
      poller.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(client.getDeviceStatus).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(629_000);
      expect(client.getDeviceStatus).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(client.getDeviceStatus).toHaveBeenCalledTimes(3);
      expect(onStatus).toHaveBeenCalledTimes(2);
      expect(device.isReachable()).toBe(true);
    });

    it('should pause 10 minutes plus a margin when Winix sends no Retry-After', async () => {
      vi.spyOn(Math, 'random').mockReturnValue(0);
      client.getDeviceStatus.mockResolvedValue(mockStatus);
      await poller.initialFetch();

      client.getDeviceStatus.mockRejectedValueOnce(new RateLimitError());
      poller.start();
      await vi.advanceTimersByTimeAsync(0);

      await vi.advanceTimersByTimeAsync(629_000);
      expect(client.getDeviceStatus).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(client.getDeviceStatus).toHaveBeenCalledTimes(3);
    });

    it('should not pause status when a command is rate limited', async () => {
      client.getDeviceStatus.mockResolvedValue(mockStatus);
      poller = newPoller(DEFAULT_POLLING_SETTINGS.intervalMs);
      await poller.initialFetch();
      poller.start();

      client.setPlasmawave.mockRejectedValueOnce(new RateLimitError(600_000));
      device.setPlasmawave(Plasmawave.Off);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(client.setPlasmawave).toHaveBeenCalledTimes(1);
      client.getDeviceStatus.mockClear();

      poller.refresh();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(client.getDeviceStatus).toHaveBeenCalledTimes(1);
    });

    it('should hold a requested poll until the pause is over', async () => {
      vi.spyOn(Math, 'random').mockReturnValue(0);
      client.getDeviceStatus.mockResolvedValue(mockStatus);
      await poller.initialFetch();

      client.getDeviceStatus.mockRejectedValueOnce(new RateLimitError(600_000));
      poller.start();
      await vi.advanceTimersByTimeAsync(0);
      client.getDeviceStatus.mockClear();

      poller.refresh();
      await vi.advanceTimersByTimeAsync(629_000);
      expect(client.getDeviceStatus).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1_000);
      expect(client.getDeviceStatus).toHaveBeenCalledTimes(1);
    });

    it('should not spend an early read while Winix has the purifier paused', async () => {
      vi.spyOn(Math, 'random').mockReturnValue(0);
      client.getDeviceStatus.mockResolvedValue(mockStatus);
      poller = newPoller(DEFAULT_POLLING_SETTINGS.intervalMs);
      await poller.initialFetch();
      client.getDeviceStatus.mockRejectedValueOnce(new RateLimitError(600_000));
      poller.start();
      await vi.advanceTimersByTimeAsync(0);

      poller.refresh();
      await vi.advanceTimersByTimeAsync(630_000);
      client.getDeviceStatus.mockClear();

      poller.refresh();
      await vi.advanceTimersByTimeAsync(DEFAULT_POLLING_SETTINGS.refreshDelayMs);
      expect(client.getDeviceStatus).toHaveBeenCalledTimes(1);
    });

    it('should handle RateLimitError during initialFetch gracefully', async () => {
      client.getDeviceStatus.mockRejectedValue(new RateLimitError());
      await poller.initialFetch();

      expect(device.hasData()).toBe(false);
      expect(mockLog.warn).toHaveBeenCalledWith(expect.stringContaining('RateLimitError, using defaults'));
    });
  });

  describe('NoDataError handling', () => {
    it('should stay reachable through repeated NoDataErrors', async () => {
      client.getDeviceStatus.mockResolvedValue(mockStatus);
      await poller.initialFetch();

      client.getDeviceStatus.mockRejectedValue(new NoDataError());
      poller.start();

      for (let i = 0; i < 5; i++) {
        await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
      }

      expect(device.isReachable()).toBe(true);
    });

    it('should retain last-known state across NoDataError polls', async () => {
      client.getDeviceStatus.mockResolvedValue({ ...mockStatus, airflow: Airflow.High });
      await poller.initialFetch();

      client.getDeviceStatus.mockRejectedValue(new NoDataError());
      poller.start();
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);

      expect(device.getPower()).toBe(Power.On);
      expect(device.getAirflow()).toBe(Airflow.High);
    });
  });

  describe('UpstreamUnavailableError handling', () => {
    it('should stay reachable through repeated UpstreamUnavailableErrors', async () => {
      client.getDeviceStatus.mockResolvedValue(mockStatus);
      await poller.initialFetch();

      client.getDeviceStatus.mockRejectedValue(new UpstreamUnavailableError('HTTP 504'));
      poller.start();

      for (let i = 0; i < 5; i++) {
        await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
      }

      expect(device.isReachable()).toBe(true);
    });

    it('should retain last-known state across UpstreamUnavailableError polls', async () => {
      client.getDeviceStatus.mockResolvedValue({ ...mockStatus, airflow: Airflow.High });
      await poller.initialFetch();

      client.getDeviceStatus.mockRejectedValue(new UpstreamUnavailableError('EAI_AGAIN'));
      poller.start();
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);

      expect(device.getPower()).toBe(Power.On);
      expect(device.getAirflow()).toBe(Airflow.High);
    });

    it('should handle UpstreamUnavailableError during initialFetch gracefully', async () => {
      client.getDeviceStatus.mockRejectedValue(new UpstreamUnavailableError('HTTP 504'));
      await poller.initialFetch();

      expect(device.hasData()).toBe(false);
      expect(mockLog.warn).toHaveBeenCalledWith(expect.stringContaining('UpstreamUnavailableError, using defaults'));
    });
  });

  describe('first-poll timing', () => {
    // Longer than the failed-fetch retry, so the two branches are observably different.
    const LONG_POLL_MS = 5 * 60 * 1000;
    let longPoller: DevicePoller;

    beforeEach(() => {
      longPoller = newPoller(LONG_POLL_MS);
    });

    it('uses full-interval jitter when initialFetch succeeded', async () => {
      vi.spyOn(Math, 'random').mockReturnValue(0.99);

      client.getDeviceStatus.mockResolvedValue(mockStatus);
      await longPoller.initialFetch();

      client.getDeviceStatus.mockClear();
      longPoller.start();

      await vi.advanceTimersByTimeAsync(90_000);
      expect(client.getDeviceStatus).not.toHaveBeenCalled();
    });

    it('waits out Retry-After plus a margin after a rate-limited initialFetch', async () => {
      client.getDeviceStatus.mockRejectedValue(new RateLimitError(600_000));
      await longPoller.initialFetch();
      expect(device.hasData()).toBe(false);

      client.getDeviceStatus.mockClear();
      client.getDeviceStatus.mockResolvedValue(mockStatus);
      longPoller.start();

      await vi.advanceTimersByTimeAsync(629_000);
      expect(client.getDeviceStatus).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1_000);
      expect(client.getDeviceStatus).toHaveBeenCalledTimes(1);
      expect(device.hasData()).toBe(true);
    });

    it('retries quickly after UpstreamUnavailableError during initialFetch', async () => {
      client.getDeviceStatus.mockRejectedValue(new UpstreamUnavailableError('HTTP 504'));
      await longPoller.initialFetch();
      expect(device.hasData()).toBe(false);

      client.getDeviceStatus.mockClear();
      client.getDeviceStatus.mockResolvedValue(mockStatus);
      longPoller.start();

      await vi.advanceTimersByTimeAsync(90_000);
      expect(client.getDeviceStatus).toHaveBeenCalledTimes(1);
      expect(device.hasData()).toBe(true);
    });
  });
});
