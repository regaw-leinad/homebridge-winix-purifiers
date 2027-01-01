import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { Mode, Power, RateLimitError, WinixEvent, WinixEventApi } from 'winix-api';
import { DEFAULT_LIVE_SETTINGS, liveSettings } from '../../src/status/live-settings';
import { LiveStatusSource } from '../../src/status/live-status-source';
import { StatusListener } from '../../src/status/status-source';

const mockLog = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any;

const { reportIntervalMs, replyTimeoutMs, refreshDelayMs, reconnectMinMs, lateReportWindowMs } = DEFAULT_LIVE_SETTINGS;

class FakeStream extends EventEmitter {
  connect = vi.fn(async () => undefined);
  close = vi.fn(async () => undefined);
}

const attributes = (deviceId: string, apiNo: string, values: Record<string, string>): WinixEvent => ({
  type: 'attributes', deviceId, productGroup: 'Air01', modelId: 'C545', apiNo, attributes: values,
});
const status = (deviceId: string, values: Record<string, string> = { A02: '1', A03: '01', A04: '01', A21: '100', S14: '80' }) =>
  attributes(deviceId, WinixEventApi.Status, values);
const presence = (deviceId: string, connected: boolean, disconnectReason?: string): WinixEvent =>
  ({ type: 'presence', deviceId, connected, disconnectReason });

const newListener = () => ({ status: vi.fn(), reachable: vi.fn() }) satisfies StatusListener;

describe('LiveStatusSource', () => {
  const requester = { requestDeviceStatus: vi.fn() };
  const onAvailable = vi.fn();
  const sightings = { unknown: vi.fn(), unregistered: vi.fn() };
  let stream: FakeStream;
  let source: LiveStatusSource;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    requester.requestDeviceStatus.mockResolvedValue(undefined);
    stream = new FakeStream();
    source = new LiveStatusSource(stream, requester, DEFAULT_LIVE_SETTINGS, mockLog, sightings);
  });

  afterEach(async () => {
    await source.stop();
    vi.useRealTimers();
  });

  async function watchAnswered(deviceId: string) {
    const listener = newListener();
    const watching = source.watch(deviceId, listener, mockLog);
    await vi.advanceTimersByTimeAsync(0);
    stream.emit('event', status(deviceId));
    await watching;
    listener.status.mockClear();
    requester.requestDeviceStatus.mockClear();
    return listener;
  }

  async function watchUnanswered(deviceId: string) {
    const listener = newListener();
    const watching = source.watch(deviceId, listener, mockLog);
    await vi.advanceTimersByTimeAsync(replyTimeoutMs);
    await watching;
    return listener;
  }

  describe('connecting', () => {
    it('reports itself available once connected', async () => {
      await source.start(onAvailable);

      expect(stream.connect).toHaveBeenCalledTimes(1);
      expect(onAvailable).toHaveBeenCalledWith(true);
    });

    it('reports itself unavailable when it cannot connect, and keeps retrying with a growing delay', async () => {
      stream.connect.mockRejectedValue(new Error('refused'));
      await source.start(onAvailable);
      expect(onAvailable).toHaveBeenCalledWith(false);

      await vi.advanceTimersByTimeAsync(reconnectMinMs);
      expect(stream.connect).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(reconnectMinMs);
      expect(stream.connect).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(reconnectMinMs);
      expect(stream.connect).toHaveBeenCalledTimes(3);
      expect(onAvailable).toHaveBeenCalledTimes(1);
    });

    it('becomes available when a retry connects', async () => {
      stream.connect.mockRejectedValueOnce(new Error('refused'));
      await source.start(onAvailable);

      await vi.advanceTimersByTimeAsync(reconnectMinMs);
      expect(onAvailable).toHaveBeenLastCalledWith(true);
    });

    it('reconnects after the connection closes and asks every purifier to report again', async () => {
      await source.start(onAvailable);
      await watchAnswered('dev-1');
      await watchAnswered('dev-2');

      stream.emit('close', new Error('keepalive timeout'));
      expect(onAvailable).toHaveBeenLastCalledWith(false);

      await vi.advanceTimersByTimeAsync(reconnectMinMs);
      expect(onAvailable).toHaveBeenLastCalledWith(true);
      expect(requester.requestDeviceStatus).toHaveBeenCalledWith('dev-1');
      expect(requester.requestDeviceStatus).toHaveBeenCalledWith('dev-2');
    });

    it('does not ask for reports while disconnected', async () => {
      await source.start(onAvailable);
      await watchAnswered('dev-1');
      stream.connect.mockRejectedValue(new Error('refused'));

      stream.emit('close');
      await vi.advanceTimersByTimeAsync(reportIntervalMs * 2);

      expect(requester.requestDeviceStatus).not.toHaveBeenCalled();
    });

    it('closes the connection and stops everything on stop', async () => {
      await source.start(onAvailable);
      await watchAnswered('dev-1');

      await source.stop();
      await vi.advanceTimersByTimeAsync(reportIntervalMs * 2);

      expect(stream.close).toHaveBeenCalled();
      expect(requester.requestDeviceStatus).not.toHaveBeenCalled();
    });
  });

  describe('watching a purifier', () => {
    it('asks it to report and resolves when the status arrives', async () => {
      await source.start(onAvailable);
      const listener = newListener();

      const watching = source.watch('dev-1', listener, mockLog);
      await vi.advanceTimersByTimeAsync(0);
      expect(requester.requestDeviceStatus).toHaveBeenCalledWith('dev-1');

      stream.emit('event', status('dev-1'));
      await watching;

      expect(listener.status).toHaveBeenCalledWith(expect.objectContaining({
        power: Power.On, mode: Mode.Auto, filterHours: 100, ambientLight: 80,
      }));
    });

    it('resolves without a status when the purifier does not answer', async () => {
      await source.start(onAvailable);

      const listener = await watchUnanswered('dev-1');

      expect(listener.status).not.toHaveBeenCalled();
      expect(listener.reachable).not.toHaveBeenCalled();
    });

    it('resolves at once while disconnected, then asks when connected', async () => {
      stream.connect.mockRejectedValueOnce(new Error('refused'));
      await source.start(onAvailable);
      const listener = newListener();

      await source.watch('dev-1', listener, mockLog);
      expect(requester.requestDeviceStatus).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(reconnectMinMs);
      expect(requester.requestDeviceStatus).toHaveBeenCalledWith('dev-1');
    });

    it('stops asking after unwatch', async () => {
      await source.start(onAvailable);
      const listener = await watchAnswered('dev-1');

      source.unwatch('dev-1');
      stream.emit('event', status('dev-1'));
      await vi.advanceTimersByTimeAsync(reportIntervalMs * 2);

      expect(requester.requestDeviceStatus).not.toHaveBeenCalled();
      expect(listener.status).not.toHaveBeenCalled();
    });
  });

  describe('pushed messages', () => {
    it('delivers a pushed status', async () => {
      await source.start(onAvailable);
      const listener = await watchAnswered('dev-1');

      stream.emit('event', status('dev-1', { A02: '0' }));

      expect(listener.status).toHaveBeenCalledWith({ power: Power.Off, attributes: { A02: '0' } });
    });

    it('delivers a sensor message as a partial status', async () => {
      await source.start(onAvailable);
      const listener = await watchAnswered('dev-1');

      stream.emit('event', attributes('dev-1', WinixEventApi.Sensors, { S14: '12' }));

      expect(listener.status).toHaveBeenCalledWith({ ambientLight: 12, attributes: { S14: '12' } });
    });

    it('ignores error and parameter messages', async () => {
      await source.start(onAvailable);
      const listener = await watchAnswered('dev-1');

      stream.emit('event', attributes('dev-1', WinixEventApi.Error, { E01: '0' }));
      stream.emit('event', attributes('dev-1', WinixEventApi.Parameters, { P01: '6480' }));

      expect(listener.status).not.toHaveBeenCalled();
    });

    it('ignores messages for purifiers it is not watching', async () => {
      await source.start(onAvailable);
      const listener = await watchAnswered('dev-1');

      stream.emit('event', status('dev-2'));

      expect(listener.status).not.toHaveBeenCalled();
    });

    // What a newly paired or shared C545 sends: readings under a device id not in the list yet.
    it('says which purifier reported when it is not watching it', async () => {
      await source.start(onAvailable);
      await watchAnswered('dev-1');

      stream.emit('event', status('dev-2'));

      expect(sightings.unknown.mock.calls).toEqual([['dev-2']]);
    });

    it('says nothing for a purifier it is not watching going offline', async () => {
      await source.start(onAvailable);
      await watchAnswered('dev-1');

      stream.emit('event', presence('dev-2', false));

      expect(sightings.unknown).not.toHaveBeenCalled();
    });

    it('passes on a purifier going offline and coming back', async () => {
      await source.start(onAvailable);
      const listener = await watchAnswered('dev-1');

      stream.emit('event', presence('dev-1', false));
      expect(listener.reachable).toHaveBeenLastCalledWith(false);

      stream.emit('event', presence('dev-1', true));
      expect(listener.reachable).toHaveBeenLastCalledWith(true);
    });

    it('drops a reading that lands just after the purifier went offline', async () => {
      await source.start(onAvailable);
      const listener = await watchAnswered('dev-1');

      stream.emit('event', presence('dev-1', false, 'CLIENT_INITIATED_DISCONNECT'));
      stream.emit('event', attributes('dev-1', WinixEventApi.Sensors, { S14: '219' }));

      expect(listener.status).not.toHaveBeenCalled();
      expect(listener.reachable).toHaveBeenLastCalledWith(false);
    });

    it('takes a reading well after the purifier went offline as it being back', async () => {
      await source.start(onAvailable);
      const listener = await watchAnswered('dev-1');

      stream.emit('event', presence('dev-1', false, 'CLIENT_INITIATED_DISCONNECT'));
      await vi.advanceTimersByTimeAsync(lateReportWindowMs);
      stream.emit('event', status('dev-1'));

      expect(listener.status).toHaveBeenCalledTimes(1);
    });

    // What a C545 sent each time its Wi-Fi button was pressed.
    it('says in the log when a purifier had its Wi-Fi turned off', async () => {
      await source.start(onAvailable);
      await watchAnswered('dev-1');

      stream.emit('event', presence('dev-1', false, 'CLIENT_INITIATED_DISCONNECT'));

      expect(mockLog.warn).toHaveBeenCalledWith(expect.stringContaining('Wi-Fi was turned off at the purifier'));
    });

    it('says in the log when a purifier lost its connection, and when it is back', async () => {
      await source.start(onAvailable);
      await watchAnswered('dev-1');

      stream.emit('event', presence('dev-1', false, 'MQTT_KEEP_ALIVE_TIMEOUT'));
      stream.emit('event', presence('dev-1', false, 'MQTT_KEEP_ALIVE_TIMEOUT'));
      stream.emit('event', presence('dev-1', true));

      const lost = mockLog.warn.mock.calls.filter((call: string[]) => call[0].includes('lost its connection to Winix'));
      expect(lost).toHaveLength(1);
      expect(lost[0][0]).toContain('MQTT_KEEP_ALIVE_TIMEOUT');
      expect(mockLog.info).toHaveBeenCalledWith(expect.stringContaining('reconnected to Winix'));
    });
  });

  describe('asking for reports', () => {
    it('asks each purifier on the report interval', async () => {
      await source.start(onAvailable);
      await watchAnswered('dev-1');

      await vi.advanceTimersByTimeAsync(reportIntervalMs - 1);
      expect(requester.requestDeviceStatus).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(requester.requestDeviceStatus).toHaveBeenCalledTimes(1);
      stream.emit('event', status('dev-1'));

      await vi.advanceTimersByTimeAsync(reportIntervalMs);
      expect(requester.requestDeviceStatus).toHaveBeenCalledTimes(2);
    });

    it('asks soon after a refresh when no status was pushed', async () => {
      await source.start(onAvailable);
      await watchAnswered('dev-1');

      source.refresh('dev-1');
      await vi.advanceTimersByTimeAsync(refreshDelayMs);

      expect(requester.requestDeviceStatus).toHaveBeenCalledTimes(1);
    });

    it('still asks after a refresh when a status was pushed first, since that push may predate the command', async () => {
      await source.start(onAvailable);
      await watchAnswered('dev-1');

      source.refresh('dev-1');
      stream.emit('event', status('dev-1'));
      await vi.advanceTimersByTimeAsync(refreshDelayMs);

      expect(requester.requestDeviceStatus).toHaveBeenCalledTimes(1);
    });

    it('asks once after a burst of refreshes', async () => {
      await source.start(onAvailable);
      await watchAnswered('dev-1');

      source.refresh('dev-1');
      await vi.advanceTimersByTimeAsync(refreshDelayMs - 1);
      source.refresh('dev-1');
      await vi.advanceTimersByTimeAsync(refreshDelayMs);

      expect(requester.requestDeviceStatus).toHaveBeenCalledTimes(1);
    });

    it('stops asking while Winix rate limits the request, and still delivers pushes', async () => {
      await source.start(onAvailable);
      const listener = await watchAnswered('dev-1');
      requester.requestDeviceStatus.mockRejectedValueOnce(new RateLimitError(15 * 60 * 1000));

      await vi.advanceTimersByTimeAsync(reportIntervalMs);
      expect(requester.requestDeviceStatus).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(reportIntervalMs * 2);
      expect(requester.requestDeviceStatus).toHaveBeenCalledTimes(1);

      stream.emit('event', status('dev-1'));
      expect(listener.status).toHaveBeenCalledTimes(1);
      expect(listener.reachable).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(reportIntervalMs);
      expect(requester.requestDeviceStatus).toHaveBeenCalledTimes(2);
    });

    it('does not count a failed request as a missed reply', async () => {
      await source.start(onAvailable);
      const listener = await watchAnswered('dev-1');
      requester.requestDeviceStatus.mockRejectedValue(new Error('HTTP 504'));

      await vi.advanceTimersByTimeAsync(reportIntervalMs * 3 + replyTimeoutMs);

      expect(listener.reachable).not.toHaveBeenCalled();
    });

    it('reports a purifier unreachable when Winix refuses the request as not connected', async () => {
      await source.start(onAvailable);
      const listener = await watchAnswered('dev-1');
      requester.requestDeviceStatus.mockRejectedValue(new Error('device not connected'));

      await vi.advanceTimersByTimeAsync(reportIntervalMs);

      expect(listener.reachable).toHaveBeenLastCalledWith(false);
      expect(mockLog.warn).toHaveBeenCalledWith(expect.stringContaining('lost its connection to Winix'));
      expect(onAvailable).not.toHaveBeenCalledWith(false);
      expect(sightings.unregistered).not.toHaveBeenCalled();
    });

    // What Winix answered for a C545 after it was removed from the account.
    it('says which purifier Winix refused as not registered', async () => {
      await source.start(onAvailable);
      const listener = await watchAnswered('dev-1');
      requester.requestDeviceStatus.mockRejectedValue(new Error('device not registered'));

      await vi.advanceTimersByTimeAsync(reportIntervalMs);

      expect(listener.reachable).toHaveBeenLastCalledWith(false);
      expect(sightings.unregistered).toHaveBeenCalledWith('dev-1');
    });

    // What Winix answered for a C545 after it was removed from the account.
    it('reports a purifier unreachable when Winix refuses the request as not registered', async () => {
      await source.start(onAvailable);
      const listener = await watchAnswered('dev-1');
      requester.requestDeviceStatus.mockRejectedValue(new Error('device not registered'));

      await vi.advanceTimersByTimeAsync(reportIntervalMs);

      expect(listener.reachable).toHaveBeenLastCalledWith(false);
    });
  });

  describe('purifiers that stop answering', () => {
    it('reports one unreachable after two missed replies in a row while another still answers', async () => {
      await source.start(onAvailable);
      const quietOne = await watchAnswered('dev-1');
      await watchAnswered('dev-2');

      await vi.advanceTimersByTimeAsync(reportIntervalMs);
      stream.emit('event', status('dev-2'));
      await vi.advanceTimersByTimeAsync(replyTimeoutMs);
      expect(quietOne.reachable).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(reportIntervalMs - replyTimeoutMs);
      stream.emit('event', status('dev-2'));
      await vi.advanceTimersByTimeAsync(replyTimeoutMs);

      expect(quietOne.reachable).toHaveBeenLastCalledWith(false);
      expect(onAvailable).toHaveBeenLastCalledWith(true);
      expect(stream.close).not.toHaveBeenCalled();
    });

    it('counts it reachable again as soon as it sends anything', async () => {
      await source.start(onAvailable);
      const listener = await watchAnswered('dev-1');
      await watchAnswered('dev-2');

      await vi.advanceTimersByTimeAsync(reportIntervalMs);
      stream.emit('event', status('dev-2'));
      await vi.advanceTimersByTimeAsync(replyTimeoutMs);
      stream.emit('event', attributes('dev-1', WinixEventApi.Sensors, { S14: '5' }));

      await vi.advanceTimersByTimeAsync(reportIntervalMs);
      await vi.advanceTimersByTimeAsync(replyTimeoutMs);

      expect(listener.reachable).not.toHaveBeenCalled();
    });

    it('reports itself unavailable and reconnects when no purifier answers', async () => {
      await source.start(onAvailable);
      await watchAnswered('dev-1');

      await vi.advanceTimersByTimeAsync(reportIntervalMs + replyTimeoutMs);
      expect(onAvailable).toHaveBeenLastCalledWith(true);

      await vi.advanceTimersByTimeAsync(reportIntervalMs);
      expect(onAvailable).toHaveBeenLastCalledWith(false);
      expect(stream.close).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(reconnectMinMs);
      expect(stream.connect).toHaveBeenCalledTimes(2);
    });

    it('stays unavailable after that reconnect until a purifier is heard from', async () => {
      await source.start(onAvailable);
      const listener = await watchAnswered('dev-1');
      await vi.advanceTimersByTimeAsync(reportIntervalMs * 2 + replyTimeoutMs);
      await vi.advanceTimersByTimeAsync(reconnectMinMs);
      expect(onAvailable).toHaveBeenLastCalledWith(false);

      stream.emit('event', status('dev-1'));

      expect(onAvailable).toHaveBeenLastCalledWith(true);
      expect(listener.status).toHaveBeenCalledTimes(1);
    });

    it('stays available when the silent purifier is known to be offline', async () => {
      await source.start(onAvailable);
      await watchAnswered('dev-1');
      stream.emit('event', presence('dev-1', false));

      await vi.advanceTimersByTimeAsync(reportIntervalMs * 3 + replyTimeoutMs);

      expect(onAvailable).toHaveBeenLastCalledWith(true);
      expect(stream.close).not.toHaveBeenCalled();
    });
  });
});

describe('liveSettings', () => {
  it('defaults to a five minute report interval', () => {
    expect(liveSettings({}, { info: vi.fn() }).reportIntervalMs).toBe(300_000);
  });

  it('uses the configured interval', () => {
    expect(liveSettings({ liveReportIntervalSeconds: 120 }, { info: vi.fn() }).reportIntervalMs).toBe(120_000);
  });

  it('raises an interval below the minimum and says so', () => {
    const log = { info: vi.fn() };

    expect(liveSettings({ liveReportIntervalSeconds: 5 }, log).reportIntervalMs).toBe(60_000);
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('raised from 5s to 60s'));
  });
});
