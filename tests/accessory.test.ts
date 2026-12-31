import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { WinixPurifierAccessory } from '../src/accessory';
import { WinixPlatformConfig } from '../src/config';
import { DEFAULT_CONTROL_SETTINGS } from '../src/control/control-loop';
import { COMMAND_RETRY_DELAY_MS as RETRY_DELAY_MS } from '../src/device';
import { axios, FakeWinix, hap, setupAccessory } from './harness';

const SPEED_BY_AIRFLOW: Record<string, number> = { '06': 1, '01': 25, '02': 50, '03': 75, '05': 100 };
const { startDelayMs: START_MS, reportTimeoutMs: REPORT_MS } = DEFAULT_CONTROL_SETTINGS;

async function setup(winix: FakeWinix, config?: WinixPlatformConfig) {
  const s = await setupAccessory({ config });

  const purifier = s.accessory.getService(hap.Service.AirPurifier)!;
  const speed = purifier.getCharacteristic(hap.Characteristic.RotationSpeed);
  const active = purifier.getCharacteristic(hap.Characteristic.Active);
  const targetState = purifier.getCharacteristic(hap.Characteristic.TargetAirPurifierState);

  const expectHomeKitMatchesDevice = () => {
    expect(speed.value).toBe(SPEED_BY_AIRFLOW[winix.attributes.A04]);
    expect(targetState.value).toBe(winix.attributes.A03 === '01'
      ? hap.Characteristic.TargetAirPurifierState.AUTO
      : hap.Characteristic.TargetAirPurifierState.MANUAL);
  };

  return { ...s, speed, active, expectHomeKitMatchesDevice };
}

const airflowLogs = (fn: ReturnType<typeof vi.fn>) => fn.mock.calls.filter(c => String(c[0]).includes('airflow'));

// The harness polls, so no report follows a command and each one waits out the report timeout.
describe('Writes through real HAP and a real WinixClient', () => {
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
    handlers.forEach(h => h.stop());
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
    expect(winix.controlRequests()).toEqual([]);
    await vi.advanceTimersByTimeAsync(START_MS);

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
    await vi.advanceTimersByTimeAsync(30_000);

    expect(winix.controlRequests()).toEqual(['A04:05']);
    s.expectHomeKitMatchesDevice();
  });

  it('switches out of Auto before setting the speed', async () => {
    winix.attributes.A03 = '01';
    const s = await start();

    await s.hapWrite(s.speed, 75);
    expect(s.speed.value).toBe(75);
    await vi.advanceTimersByTimeAsync(START_MS);
    expect(winix.controlRequests()).toEqual(['A03:02']);

    await vi.advanceTimersByTimeAsync(REPORT_MS);
    expect(winix.controlRequests()).toEqual(['A03:02', 'A04:03']);
    s.expectHomeKitMatchesDevice();
  });

  it('sends a scene in order: power, then mode, then speed', async () => {
    winix.attributes.A02 = '0';
    winix.attributes.A03 = '01';
    const s = await start();

    await s.hapWrite(s.speed, 75);
    await s.hapWrite(s.active, hap.Characteristic.Active.ACTIVE);
    await vi.advanceTimersByTimeAsync(30_000);

    expect(winix.controlRequests()).toEqual(['A02:1', 'A03:02', 'A04:03']);
    s.expectHomeKitMatchesDevice();
  });

  it('checks the result with one status request', async () => {
    winix.attributes.A03 = '01';
    const s = await start();

    await s.hapWrite(s.speed, 75);
    await vi.advanceTimersByTimeAsync(30_000);

    expect(winix.statusRequests()).toBe(1);
  });

  it('answers HomeKit before a slow write finishes, with no HAP slow-write warning', async () => {
    winix.attributes.A03 = '01';
    const s = await start();
    winix.latencyMs = 4_000;

    let status: number | undefined;
    void s.hapWrite(s.active, hap.Characteristic.Active.INACTIVE).then(r => {
      status = r;
    });
    void s.hapWrite(s.speed, 75);
    await vi.advanceTimersByTimeAsync(0);
    expect(status).toBe(0);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(s.warnings).toEqual([]);
  });

  describe('when Winix rate limits the write', () => {
    it('stays up, warns once, and reverts HomeKit', async () => {
      const s = await start();
      winix.failControl.A04 = 429;

      await s.hapWrite(s.speed, 25);
      await s.hapWrite(s.speed, 50);
      await s.hapWrite(s.speed, 75);
      expect(s.speed.value).toBe(75);
      await vi.advanceTimersByTimeAsync(START_MS);

      expect(unhandled).toEqual([]);
      expect(airflowLogs(s.logger.warn)).toHaveLength(1);
      expect(airflowLogs(s.logger.error)).toHaveLength(0);
      expect(winix.statusRequests()).toBe(0);
      s.expectHomeKitMatchesDevice();
    });

    it('resyncs from Winix, since status has its own limit', async () => {
      const s = await start();
      winix.failControl.A04 = 429;

      await s.hapWrite(s.speed, 75);
      // Someone changes the speed on the purifier itself.
      winix.attributes.A04 = '02';
      await vi.advanceTimersByTimeAsync(10_000);

      expect(winix.statusRequests()).toBe(1);
      s.expectHomeKitMatchesDevice();
    });

    it('shows Manual when the mode switch landed but the speed did not', async () => {
      winix.attributes.A03 = '01';
      const s = await start();
      winix.failControl.A04 = 429;

      await s.hapWrite(s.speed, 75);
      await vi.advanceTimersByTimeAsync(10_000);

      expect(winix.controlRequests()).toEqual(['A03:02', 'A04:03']);
      expect(winix.attributes.A03).toBe('02');
      s.expectHomeKitMatchesDevice();
    });
  });

  it('warns on a Winix 5xx and reverts', async () => {
    const s = await start();
    winix.failControl.A04 = 503;

    await s.hapWrite(s.speed, 75);
    await vi.advanceTimersByTimeAsync(START_MS + RETRY_DELAY_MS);

    expect(airflowLogs(s.logger.warn)).toHaveLength(1);
    s.expectHomeKitMatchesDevice();
  });

  it('logs an unexpected failure as an error and reverts', async () => {
    const s = await start();
    winix.failControl.A04 = 400;

    await s.hapWrite(s.speed, 75);
    await vi.advanceTimersByTimeAsync(START_MS);

    expect(airflowLogs(s.logger.error)).toHaveLength(1);
    s.expectHomeKitMatchesDevice();
  });

  it('ends on the later value when a write arrives while a slow one is out', async () => {
    const s = await start();
    winix.latencyMs = 3_000;

    await s.hapWrite(s.speed, 50);
    await vi.advanceTimersByTimeAsync(600);
    await s.hapWrite(s.speed, 100);
    await vi.advanceTimersByTimeAsync(30_000);

    expect(winix.controlRequests()).toEqual(['A04:02', 'A04:05']);
    s.expectHomeKitMatchesDevice();
  });

  describe('turning the PlasmaWave, Auto and Sleep switches off', () => {
    const SWITCHES = ['switch-plasmawave', 'switch-auto', 'switch-sleep'];

    async function startWithSwitches() {
      const s = await setup(winix, { exposePlasmawave: true, exposeAutoSwitch: true, exposeSleepSwitch: true });
      handlers.push(s.handler);
      winix.requests.length = 0;
      const on = (subtype: string) =>
        s.accessory.getServiceById(hap.Service.Switch, subtype)!.getCharacteristic(hap.Characteristic.On);
      return { ...s, on };
    }

    it.each(SWITCHES)('leaves a purifier that is off, off (%s)', async subtype => {
      winix.attributes.A02 = '0';
      const s = await startWithSwitches();

      expect(await s.hapWrite(s.on(subtype), false)).toBe(0);
      await vi.advanceTimersByTimeAsync(30_000);

      expect(winix.controlRequests()).toEqual([]);
      expect(winix.attributes.A02).toBe('0');
    });

    it('turns the purifier off when a scene writes power off first', async () => {
      winix.attributes.A07 = '1';
      const s = await startWithSwitches();

      await s.hapWrite(s.active, hap.Characteristic.Active.INACTIVE);
      for (const subtype of SWITCHES) {
        await s.hapWrite(s.on(subtype), false);
      }
      await vi.advanceTimersByTimeAsync(30_000);

      expect(winix.controlRequests()).toEqual(['A02:0']);
    });

    it('turns the purifier off when a scene writes power off last', async () => {
      winix.attributes.A07 = '1';
      const s = await startWithSwitches();

      for (const subtype of SWITCHES) {
        await s.hapWrite(s.on(subtype), false);
      }
      await s.hapWrite(s.active, hap.Characteristic.Active.INACTIVE);
      await vi.advanceTimersByTimeAsync(30_000);

      expect(winix.controlRequests()).toEqual(['A02:0']);
    });

    it('turns PlasmaWave off on a running purifier', async () => {
      winix.attributes.A07 = '1';
      const s = await startWithSwitches();

      await s.hapWrite(s.on('switch-plasmawave'), false);
      await vi.advanceTimersByTimeAsync(30_000);

      expect(winix.controlRequests()).toEqual(['A07:0']);
    });

    it('leaves Auto on a running purifier', async () => {
      winix.attributes.A03 = '01';
      const s = await startWithSwitches();

      await s.hapWrite(s.on('switch-auto'), false);
      await vi.advanceTimersByTimeAsync(30_000);

      expect(winix.controlRequests()).toEqual(['A03:02']);
    });

    it('leaves Sleep on a running purifier', async () => {
      winix.attributes.A04 = '06';
      const s = await startWithSwitches();

      await s.hapWrite(s.on('switch-sleep'), false);
      await vi.advanceTimersByTimeAsync(30_000);

      expect(winix.controlRequests()).toEqual(['A04:01']);
    });

    it('still turns the purifier on when a switch is turned on', async () => {
      winix.attributes.A02 = '0';
      const s = await startWithSwitches();

      await s.hapWrite(s.on('switch-plasmawave'), true);
      await vi.advanceTimersByTimeAsync(30_000);

      expect(winix.controlRequests()).toEqual(['A02:1', 'A07:1']);
    });
  });
});
