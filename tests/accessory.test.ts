import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { HomebridgeAPI } from 'homebridge/lib/api';
import { PlatformAccessory } from 'homebridge/lib/platformAccessory';
import { Characteristic as HapCharacteristic } from 'homebridge';
import { Airflow, AirQuality, DeviceStatus, Mode, Plasmawave, Power, RateLimitError } from 'winix-api';
import { WinixPurifierAccessory } from '../src/accessory';
import { DeviceLogger } from '../src/logger';
import { WinixPurifierPlatform } from '../src/platform';

const hap = new HomebridgeAPI().hap;
const handlers: WinixPurifierAccessory[] = [];

// HAP only validates client-supplied values when a connection is present, like a real write from iOS.
const connection = {} as never;

function deviceStatus(overrides: Partial<DeviceStatus> = {}): DeviceStatus {
  return {
    power: Power.On,
    mode: Mode.Manual,
    airflow: Airflow.Low,
    airQuality: AirQuality.Good,
    plasmawave: Plasmawave.Off,
    ambientLight: 100,
    filterHours: 100,
    ...overrides,
  } as DeviceStatus;
}

async function setup(status: DeviceStatus = deviceStatus()) {
  const client = {
    getDeviceStatus: vi.fn().mockResolvedValue(status),
    setPower: vi.fn().mockResolvedValue(undefined),
    setMode: vi.fn().mockResolvedValue(undefined),
    setAirflow: vi.fn().mockResolvedValue(undefined),
    setPlasmawave: vi.fn().mockResolvedValue(undefined),
  };
  const platform = {
    Service: hap.Service,
    Characteristic: hap.Characteristic,
    HapStatusError: hap.HapStatusError,
    client,
  } as unknown as WinixPurifierPlatform;

  const winixDevice = { deviceId: 'dev-1', deviceAlias: 'Bedroom', modelName: 'C545', mcuVer: '1', wifiVer: '1' };
  const accessory = new PlatformAccessory('Bedroom', hap.uuid.generate('dev-1'));
  accessory.context = { device: winixDevice } as never;

  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), success: vi.fn(), log: vi.fn() };
  const log = new DeviceLogger(logger as never, winixDevice as never);

  const handler = new WinixPurifierAccessory(platform, {}, accessory as never, undefined, log, 1);
  await handler.initialize();
  handlers.push(handler);

  const speed = accessory.getService(hap.Service.AirPurifier)!.getCharacteristic(hap.Characteristic.RotationSpeed);
  return { client, logger, handler, speed };
}

// Mirrors HAP's own write path: Accessory.handleSetCharacteristics awaits exactly this promise.
function write(c: HapCharacteristic, value: number) {
  return c.handleSetRequest(value, connection);
}

describe('RotationSpeed writes through real HAP', () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    unhandled.length = 0;
    process.on('unhandledRejection', onUnhandled);
  });

  afterEach(async () => {
    // Let any stray rejection surface before the listener is removed.
    await vi.advanceTimersByTimeAsync(1_000);
    handlers.splice(0).forEach(h => h.device.stopPolling());
    await new Promise(r => setImmediate(r));
    process.off('unhandledRejection', onUnhandled);
    vi.useRealTimers();
  });

  it('writes the debounced value and keeps it in HomeKit on success', async () => {
    const { client, speed } = await setup();

    await write(speed, 75);
    await vi.advanceTimersByTimeAsync(500);

    expect(client.setAirflow).toHaveBeenCalledTimes(1);
    expect(client.setAirflow).toHaveBeenCalledWith('dev-1', Airflow.High);
    expect(speed.value).toBe(75);
  });

  it('coalesces a slider drag into one write with the last value', async () => {
    const { client, speed } = await setup();

    await write(speed, 25);
    await vi.advanceTimersByTimeAsync(100);
    await write(speed, 50);
    await vi.advanceTimersByTimeAsync(100);
    await write(speed, 100);
    await vi.advanceTimersByTimeAsync(500);

    expect(client.setAirflow).toHaveBeenCalledTimes(1);
    expect(client.setAirflow).toHaveBeenCalledWith('dev-1', Airflow.Turbo);
  });

  it('answers HomeKit without waiting for a slow write', async () => {
    const { client, speed } = await setup(deviceStatus({ mode: Mode.Auto }));
    client.setAirflow.mockImplementation(() => new Promise(r => setTimeout(r, 5_000)));

    let answered = false;
    void write(speed, 75).then(() => {
      answered = true;
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(answered).toBe(true);
  });

  it('does not treat 0 as a speed write (power off goes through Active)', async () => {
    const { client, speed } = await setup();

    await write(speed, 0);
    await vi.advanceTimersByTimeAsync(500);

    expect(client.setAirflow).not.toHaveBeenCalled();
  });

  describe('when the write fails', () => {
    it('never leaves an unhandled rejection (Homebridge stops on one)', async () => {
      const { client, speed } = await setup();
      client.setAirflow.mockRejectedValue(new Error('boom'));

      await write(speed, 75);
      await vi.advanceTimersByTimeAsync(500);
      await new Promise(r => setImmediate(r));

      expect(unhandled).toEqual([]);
    });

    it('reverts the slider to the real speed right away, even while rate limited', async () => {
      const { client, speed } = await setup(deviceStatus({ airflow: Airflow.Low }));
      // WinixClient blocks every call during its cooldown, so the resync poll fails too.
      client.setAirflow.mockRejectedValue(new RateLimitError());
      client.getDeviceStatus.mockRejectedValue(new RateLimitError());

      await write(speed, 75);
      expect(speed.value).toBe(75);
      await vi.advanceTimersByTimeAsync(500);

      expect(speed.value).toBe(25);
    });

    it('logs a rate limit as a warning, once, for a whole slider drag', async () => {
      const { client, logger, speed } = await setup();
      client.setAirflow.mockRejectedValue(new RateLimitError());

      await write(speed, 25);
      await write(speed, 50);
      await write(speed, 75);
      await vi.advanceTimersByTimeAsync(500);

      const speedLogs = (fn: typeof logger.warn) => fn.mock.calls.filter(c => String(c[0]).includes('speed'));
      expect(speedLogs(logger.warn)).toHaveLength(1);
      expect(speedLogs(logger.error)).toHaveLength(0);
    });

    it('logs an unexpected failure as an error', async () => {
      const { client, logger, speed } = await setup();
      client.setAirflow.mockRejectedValue(new Error('boom'));

      await write(speed, 75);
      await vi.advanceTimersByTimeAsync(500);

      expect(logger.error.mock.calls.filter(c => String(c[0]).includes('speed'))).toHaveLength(1);
    });

    it('lets the next write through after a failure', async () => {
      const { client, speed } = await setup();
      client.setAirflow.mockRejectedValueOnce(new Error('boom'));

      await write(speed, 75);
      await vi.advanceTimersByTimeAsync(500);
      await write(speed, 100);
      await vi.advanceTimersByTimeAsync(500);

      expect(client.setAirflow).toHaveBeenLastCalledWith('dev-1', Airflow.Turbo);
      expect(speed.value).toBe(100);
    });
  });
});
