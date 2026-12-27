import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Mode, parseWinixEvent } from 'winix-api';
import { airQualityLevel, AirQualityLevel } from '../../src/air-quality';
import { DEFAULT_LIVE_SETTINGS } from '../../src/status/live-settings';
import { LiveStatusSource } from '../../src/status/live-status-source';
import { StatusListener } from '../../src/status/status-source';

const { reportIntervalMs, lateReportWindowMs } = DEFAULT_LIVE_SETTINGS;

const DEVICE = 'A1B2C3D4E5F6_livingroom';
const TOPIC = 'users/us-east-1:identity-1/Winix/Event/Air01/C545/';

interface Message {
  at: number;
  topic: string;
  payload: unknown;
}

const recording = (name: string): Message[] =>
  readFileSync(join(__dirname, '..', 'fixtures', 'recordings', `${name}.jsonl`), 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line));

function throughDisconnect(messages: Message[]): [Message[], Message[]] {
  const cut = messages.findIndex(message => message.topic.includes('/disconnected/')) + 1;
  return [messages.slice(0, cut), messages.slice(cut)];
}

class FakeStream extends EventEmitter {
  connect = vi.fn(async () => undefined);
  close = vi.fn(async () => undefined);

  publish(message: Message) {
    this.emit('event', parseWinixEvent(message.topic, JSON.stringify(message.payload)));
  }
}

const sensors = (deviceId: string, at: number): Message => ({
  at,
  topic: TOPIC + deviceId,
  payload: {
    header: { deviceId },
    values: { apiNo: 'A220', modelId: 'C545', deviceGroup: 'Air01', attributes: { S07: '1.0', S08: '100', S14: '219' } },
  },
});

// What real C545 purifiers sent, replayed at the pace it arrived.
describe('recorded purifier messages', () => {
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any;
  const requester = { requestDeviceStatus: vi.fn() };
  const listener = { status: vi.fn(), reachable: vi.fn() } satisfies StatusListener;
  const sightings = { unknown: vi.fn(), unregistered: vi.fn() };
  let stream: FakeStream;
  let source: LiveStatusSource;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    requester.requestDeviceStatus.mockResolvedValue(undefined);
    stream = new FakeStream();
    source = new LiveStatusSource(stream, requester, DEFAULT_LIVE_SETTINGS, log, sightings);
    await source.start(vi.fn());
    const watching = source.watch(DEVICE, listener, log);
    await vi.advanceTimersByTimeAsync(0);
    stream.publish({ ...sensors(DEVICE, 0), payload: statusPayload() });
    await watching;
    listener.status.mockClear();
  });

  afterEach(async () => {
    await source.stop();
    vi.useRealTimers();
  });

  function statusPayload() {
    return {
      header: { deviceId: DEVICE },
      values: { apiNo: 'A210', modelId: 'C545', deviceGroup: 'Air01', attributes: { A02: '1', A03: '01', A04: '01' } },
    };
  }

  async function replay(messages: Message[], after = 0): Promise<number> {
    let at = after;
    for (const message of messages) {
      await vi.advanceTimersByTimeAsync(message.at - at);
      at = message.at;
      stream.publish(message);
    }
    return at;
  }

  // Buttons pressed for a few seconds, then a short press of the Wi-Fi button and one more to
  // turn it back on. Readings and timing are from a debug log, not a raw capture.
  it('buttons, then a short press of the Wi-Fi button', async () => {
    const [pressed, backOn] = throughDisconnect(recording('c545-buttons-then-wifi-button'));

    const at = await replay(pressed);
    expect(listener.status).toHaveBeenCalledTimes(pressed.length - 1);
    expect(listener.reachable).toHaveBeenLastCalledWith(false);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('Wi-Fi was turned off at the purifier'));

    listener.status.mockClear();
    await replay([sensors(DEVICE, at + 1000)], at);
    expect(listener.status).not.toHaveBeenCalled();
    expect(listener.reachable).toHaveBeenLastCalledWith(false);

    await replay(backOn, at + 1000);
    expect(listener.reachable).toHaveBeenLastCalledWith(true);
    expect(listener.status).toHaveBeenCalledTimes(2);
    expect(listener.status.mock.calls[0][0]).toMatchObject({ mode: Mode.Auto });
  });

  it('takes readings at once when the Wi-Fi button is pressed back on within seconds', async () => {
    const [pressed, backOn] = throughDisconnect(recording('c545-buttons-then-wifi-button'));
    await replay(pressed);
    listener.status.mockClear();

    await vi.advanceTimersByTimeAsync(lateReportWindowMs / 2);
    backOn.forEach(message => stream.publish(message));

    expect(listener.reachable).toHaveBeenLastCalledWith(true);
    expect(listener.status).toHaveBeenCalledTimes(2);
  });

  // A 3 second hold starts pairing mode. The purifier says nothing, and Winix notices later.
  it('reads the Wi-Fi button being held as a lost connection', async () => {
    await replay(recording('c545-wifi-button-held'));

    expect(listener.reachable).toHaveBeenLastCalledWith(false);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('lost its connection to Winix (MQTT_KEEP_ALIVE_TIMEOUT)'));
  });

  // Bad air held by the sensor, then left to clear. The light went blue, yellow, red, yellow, blue.
  it('reads the air quality the purifier\'s light showed', async () => {
    await replay(recording('c545-air-quality-cycle'));

    const levels = listener.status.mock.calls.map(([status]) => airQualityLevel(status, ['01', '02', '03']));
    const { Good, Fair, Poor } = AirQualityLevel;
    expect(levels).toEqual([Good, Fair, Poor, Poor, Fair, Fair, Fair, Good]);
  });

  // Paired again, a purifier reports under a new device ID and Winix forgets the old one.
  it('keeps a purifier that was paired again unreachable under its old ID', async () => {
    requester.requestDeviceStatus.mockRejectedValue(new Error('device not registered'));
    await vi.advanceTimersByTimeAsync(reportIntervalMs);
    expect(listener.reachable).toHaveBeenLastCalledWith(false);
    listener.reachable.mockClear();

    await replay(recording('c545-re-paired'));

    expect(listener.reachable).not.toHaveBeenCalled();
    expect(listener.status).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
    expect(sightings.unregistered).toHaveBeenCalledWith(DEVICE);
    expect(new Set(sightings.unknown.mock.calls.flat())).toEqual(new Set(['A1B2C3D4E5F6_repaired']));
  });
});
