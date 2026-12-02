import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'module';
import type { AxiosResponse, AxiosStatic, InternalAxiosRequestConfig } from 'axios';
import { HomebridgeAPI } from 'homebridge/lib/api';
import { PlatformAccessory } from 'homebridge/lib/platformAccessory';
import { IdentifierCache } from 'hap-nodejs/dist/lib/model/IdentifierCache';
import { Characteristic } from 'homebridge';
import { WinixClient } from 'winix-api';
import { WinixPurifierAccessory } from '../src/accessory';
import { DeviceLogger } from '../src/logger';
import { WinixPurifierPlatform } from '../src/platform';

const hap = new HomebridgeAPI().hap;
// The CommonJS axios instance winix-api actually uses; an ESM import would be a separate copy.
const axios: AxiosStatic = createRequire(require.resolve('winix-api'))('axios');
const { AxiosError } = axios;
const SUCCESS = { resultCode: 'S', resultMessage: 'success' };
const SPEED_BY_AIRFLOW: Record<string, number> = { '06': 1, '01': 25, '02': 50, '03': 75, '05': 100 };

/** Stands in for us.api.winix-iot.com behind the real WinixClient. */
class FakeWinix {
  attributes: Record<string, string> = { A02: '1', A03: '02', A04: '01', A07: '0', A21: '100', S07: '1', S14: '100' };
  latencyMs = 0;
  failControl: Record<string, number> = {};
  requests: string[] = [];

  handle = async (config: InternalAxiosRequestConfig): Promise<AxiosResponse> => {
    const url = config.url!;
    this.requests.push(url);
    if (this.latencyMs) {
      await new Promise(r => setTimeout(r, this.latencyMs));
    }

    if (/\/common\/event\/sttus\/devices\/[^/]+$/.test(url)) {
      return this.ok(config, { headers: SUCCESS, body: { data: [{ attributes: { ...this.attributes } }] } });
    }

    const control = url.match(/\/common\/control\/devices\/[^/]+\/[^/]+\/(\w+):(\w+)$/);
    if (!control) {
      throw new Error(`unexpected request ${url}`);
    }
    const [, attribute, value] = control;
    const status = this.failControl[attribute];
    if (status) {
      const response = { status, statusText: '', headers: {}, config, data: {} } as AxiosResponse;
      throw new AxiosError(`HTTP ${status}`, 'ERR_BAD_RESPONSE', config, null, response);
    }
    this.attributes[attribute] = value;
    return this.ok(config, { headers: SUCCESS, body: {} });
  };

  controlRequests(): string[] {
    return this.requests.filter(u => u.includes('/control/')).map(u => u.split('/').pop()!);
  }

  statusRequests(): number {
    return this.requests.filter(u => u.includes('/sttus/')).length;
  }

  private ok(config: InternalAxiosRequestConfig, data: unknown): AxiosResponse {
    return { status: 200, statusText: 'OK', headers: {}, config, data };
  }
}

type HapAccessory = {
  aid: number;
  _assignIDs(cache: IdentifierCache): void;
  on(event: string, listener: (w: { type: string }) => void): void;
  handleSetCharacteristics(connection: unknown, request: unknown, callback: (...args: never[]) => void): void;
};

const connection = { username: 'AA:BB:CC:DD:EE:FF', remoteAddress: 'test' };

async function setup(winix: FakeWinix) {
  const platform = {
    Service: hap.Service,
    Characteristic: hap.Characteristic,
    HapStatusError: hap.HapStatusError,
    client: new WinixClient('identity-1'),
  } as unknown as WinixPurifierPlatform;

  const winixDevice = { deviceId: 'dev-1', deviceAlias: 'Bedroom', modelName: 'C545', mcuVer: '1', wifiVer: '1' };
  const accessory = new PlatformAccessory('Bedroom', hap.uuid.generate('dev-1'));
  accessory.context = { device: winixDevice } as never;

  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), success: vi.fn(), log: vi.fn() };
  const log = new DeviceLogger(logger as never, winixDevice as never);

  // Hour-long interval keeps scheduled polls out of the way; the plugin's own resync polls still run.
  const handler = new WinixPurifierAccessory(platform, { pollIntervalSeconds: 3600 }, accessory as never, undefined, log, 1);
  await handler.initialize();

  const hapAccessory = (accessory as unknown as { _associatedHAPAccessory: HapAccessory })._associatedHAPAccessory;
  hapAccessory._assignIDs(new IdentifierCache('AA:BB:CC:DD:EE:FF'));
  const warnings: string[] = [];
  hapAccessory.on('characteristic-warning', w => warnings.push(w.type));

  const purifier = accessory.getService(hap.Service.AirPurifier)!;
  const speed = purifier.getCharacteristic(hap.Characteristic.RotationSpeed);
  const active = purifier.getCharacteristic(hap.Characteristic.Active);
  const targetState = purifier.getCharacteristic(hap.Characteristic.TargetAirPurifierState);

  // The entry point HAP's server uses for a characteristic write from iOS.
  const hapWrite = (c: Characteristic, value: number) => new Promise<number>(resolve => {
    hapAccessory.handleSetCharacteristics(
      connection,
      { characteristics: [{ aid: hapAccessory.aid, iid: c.iid, value }] },
      ((_: unknown, res: { characteristics: { status: number }[] }) => resolve(res.characteristics[0].status)) as never,
    );
  });

  const expectHomeKitMatchesDevice = () => {
    expect(speed.value).toBe(SPEED_BY_AIRFLOW[winix.attributes.A04]);
    expect(targetState.value).toBe(winix.attributes.A03 === '01'
      ? hap.Characteristic.TargetAirPurifierState.AUTO
      : hap.Characteristic.TargetAirPurifierState.MANUAL);
  };

  return { handler, logger, speed, active, hapWrite, warnings, expectHomeKitMatchesDevice };
}

const speedLogs = (fn: ReturnType<typeof vi.fn>) => fn.mock.calls.filter(c => String(c[0]).includes('rotation speed'));

describe('RotationSpeed through real HAP and a real WinixClient', () => {
  let winix: FakeWinix;
  let handlers: WinixPurifierAccessory[];
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.spyOn(Math, 'random').mockReturnValue(0.99);
    winix = new FakeWinix();
    axios.defaults.adapter = winix.handle;
    handlers = [];
    unhandled.length = 0;
    process.on('unhandledRejection', onUnhandled);
  });

  afterEach(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
    await new Promise(r => setImmediate(r));
    process.off('unhandledRejection', onUnhandled);
    handlers.forEach(h => h.device.stopPolling());
    axios.defaults.adapter = undefined;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  async function start() {
    const s = await setup(winix);
    handlers.push(s.handler);
    winix.requests.length = 0;
    return s;
  }

  it('changes the purifier speed and keeps HomeKit in sync', async () => {
    const s = await start();

    expect(await s.hapWrite(s.speed, 75)).toBe(0);
    await vi.advanceTimersByTimeAsync(500);

    expect(winix.controlRequests()).toEqual(['A04:03']);
    s.expectHomeKitMatchesDevice();
  });

  it('sends one write for a slider drag', async () => {
    const s = await start();

    await s.hapWrite(s.speed, 25);
    await vi.advanceTimersByTimeAsync(100);
    await s.hapWrite(s.speed, 50);
    await vi.advanceTimersByTimeAsync(100);
    await s.hapWrite(s.speed, 100);
    await vi.advanceTimersByTimeAsync(500);

    expect(winix.controlRequests()).toEqual(['A04:05']);
    s.expectHomeKitMatchesDevice();
  });

  it('switches out of Auto before setting the speed', async () => {
    winix.attributes.A03 = '01';
    const s = await start();

    await s.hapWrite(s.speed, 75);
    await vi.advanceTimersByTimeAsync(500);
    expect(winix.controlRequests()).toEqual(['A03:02']);

    await vi.advanceTimersByTimeAsync(1_500);
    expect(winix.controlRequests()).toEqual(['A03:02', 'A04:03']);
    s.expectHomeKitMatchesDevice();
  });

  it('answers HomeKit before a slow write finishes, with no HAP slow-write warning', async () => {
    winix.attributes.A03 = '01';
    const s = await start();
    winix.latencyMs = 4_000;

    let status: number | undefined;
    void s.hapWrite(s.speed, 75).then(r => {
      status = r;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(status).toBe(0);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(s.warnings).toEqual([]);
    expect(winix.controlRequests()).toEqual(['A03:02', 'A04:03']);
    s.expectHomeKitMatchesDevice();
  });

  // Proves the harness sees HAP's slow-write warning when a handler does block.
  it('control: a blocking handler (Active) trips the HAP slow-write warning', async () => {
    const s = await start();
    winix.latencyMs = 4_000;

    void s.hapWrite(s.active, 0);
    await vi.advanceTimersByTimeAsync(3_500);

    expect(s.warnings).toContain('slow-write');
  });

  describe('when Winix rate limits the write', () => {
    it('stays up, warns once, and reverts HomeKit without calling Winix', async () => {
      const s = await start();
      winix.failControl.A04 = 429;

      await s.hapWrite(s.speed, 25);
      await s.hapWrite(s.speed, 50);
      await s.hapWrite(s.speed, 75);
      expect(s.speed.value).toBe(75);
      await vi.advanceTimersByTimeAsync(500);

      expect(unhandled).toEqual([]);
      expect(speedLogs(s.logger.warn)).toHaveLength(1);
      expect(speedLogs(s.logger.error)).toHaveLength(0);
      expect(winix.statusRequests()).toBe(0);
      s.expectHomeKitMatchesDevice();
    });

    it('holds off the API through the cooldown, then resyncs from Winix', async () => {
      const s = await start();
      winix.failControl.A04 = 429;

      await s.hapWrite(s.speed, 75);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(winix.statusRequests()).toBe(0);

      // Someone changes the speed on the purifier itself during the lockout.
      winix.attributes.A04 = '02';
      await vi.advanceTimersByTimeAsync(3_600_000);

      expect(winix.statusRequests()).toBeGreaterThan(0);
      s.expectHomeKitMatchesDevice();
    });

    it('shows Manual when the mode switch landed but the speed did not', async () => {
      winix.attributes.A03 = '01';
      const s = await start();
      winix.failControl.A04 = 429;

      await s.hapWrite(s.speed, 75);
      await vi.advanceTimersByTimeAsync(2_000);

      expect(winix.controlRequests()).toEqual(['A03:02', 'A04:03']);
      expect(winix.attributes.A03).toBe('02');
      s.expectHomeKitMatchesDevice();
    });
  });

  it('warns on a Winix 5xx and reverts', async () => {
    const s = await start();
    winix.failControl.A04 = 503;

    await s.hapWrite(s.speed, 75);
    await vi.advanceTimersByTimeAsync(500);

    expect(speedLogs(s.logger.warn)).toHaveLength(1);
    s.expectHomeKitMatchesDevice();
  });

  it('logs an unexpected failure as an error and reverts', async () => {
    const s = await start();
    winix.failControl.A04 = 400;

    await s.hapWrite(s.speed, 75);
    await vi.advanceTimersByTimeAsync(500);

    expect(speedLogs(s.logger.error)).toHaveLength(1);
    s.expectHomeKitMatchesDevice();
  });

  it('keeps a later successful write when an earlier slow one fails', async () => {
    const s = await start();
    winix.latencyMs = 3_000;
    winix.failControl.A04 = 503;

    await s.hapWrite(s.speed, 50);
    await vi.advanceTimersByTimeAsync(600);
    delete winix.failControl.A04;
    await s.hapWrite(s.speed, 100);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(winix.attributes.A04).toBe('05');
    s.expectHomeKitMatchesDevice();
  });
});
