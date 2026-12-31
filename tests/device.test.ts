import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  Airflow, AirQuality, ChildLock, Mode, Plasmawave, Power, RateLimitError, UpstreamUnavailableError, WinixClient,
} from 'winix-api';
import { Device } from '../src/device';
import { PersistentChildLock, PersistentLockState } from '../src/control/persistent-child-lock';
import { HeldPurifier } from '../src/control/settings-hold';

vi.mock('winix-api', async () => {
  const enums = {
    Power: { Off: '0', On: '1' },
    Mode: { Auto: '01', Manual: '02' },
    Airflow: { Low: '01', Medium: '02', High: '03', Turbo: '05', Sleep: '06' },
    AirQuality: { Good: '01', Fair: '02', Poor: '03' },
    Plasmawave: { Off: '0', On: '1' },
    ChildLock: { Off: '0', On: '1' },
  };

  class RateLimitError extends Error {
    constructor(public readonly retryAfterMs?: number) {
      super('Rate limited by Winix API');
      this.name = 'RateLimitError';
    }
  }

  class UpstreamUnavailableError extends Error {
    constructor(public readonly cause: string) {
      super(`Winix backend unavailable: ${cause}`);
      this.name = 'UpstreamUnavailableError';
    }
  }

  const WinixClient = vi.fn().mockImplementation(() => ({
    getDeviceStatus: vi.fn(),
    setPower: vi.fn().mockName('setPower'),
    setMode: vi.fn().mockName('setMode'),
    setAirflow: vi.fn().mockName('setAirflow'),
    setPlasmawave: vi.fn().mockName('setPlasmawave'),
    setChildLock: vi.fn().mockName('setChildLock'),
  }));

  return { ...enums, WinixClient, RateLimitError, UpstreamUnavailableError };
});

const mockLog = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
} as any;

const listener = { changed: vi.fn(), check: vi.fn() };

const DEVICE_ID = 'test-device-123';

const mockStatus = {
  power: Power.On,
  mode: Mode.Auto,
  airflow: Airflow.Low,
  airQuality: AirQuality.Good,
  plasmawave: Plasmawave.On,
  ambientLight: 150,
  filterHours: 1234,
  attributes: { A02: '1', A03: '01', A04: '01', A05: '01', A07: '1', A21: '1234', S07: '1.0', S08: '92', S14: '150' },
};

describe('Device', () => {
  let device: Device;
  let client: InstanceType<typeof WinixClient>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    client = new WinixClient('us-east-1:test-identity-id');
    device = new Device(DEVICE_ID, mockLog, client, listener);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('default state', () => {
    it('should start with default values', () => {
      expect(device.getPower()).toBe(Power.Off);
      expect(device.getMode()).toBe(Mode.Auto);
      expect(device.getAirflow()).toBe(Airflow.Low);
      expect(device.getAirQuality()).toBe(AirQuality.Good);
      expect(device.getPlasmawave()).toBe(Plasmawave.Off);
      expect(device.getAmbientLight()).toBe(0);
      expect(device.getFilterHours()).toBe(0);
      expect(device.hasData()).toBe(false);
    });
  });

  describe('apply', () => {
    it('should update state', () => {
      device.apply(mockStatus);

      expect(device.hasData()).toBe(true);
      expect(device.getPower()).toBe(Power.On);
      expect(device.getMode()).toBe(Mode.Auto);
      expect(device.getAmbientLight()).toBe(150);
      expect(device.getFilterHours()).toBe(1234);
    });

    it('should remember the attributes it has seen', () => {
      device.apply(mockStatus);

      expect(device.knowsAttributes()).toBe(true);
      expect(device.has('S14')).toBe(true);
      expect(device.has('A15')).toBe(false);
    });

    it('should keep fields a partial status leaves out', () => {
      device.apply(mockStatus);
      device.apply({ ambientLight: 20 });

      expect(device.getAmbientLight()).toBe(20);
      expect(device.getPower()).toBe(Power.On);
      expect(device.getFilterHours()).toBe(1234);
    });

    it('should merge the raw attributes of a partial status into the ones it has', () => {
      device.apply(mockStatus);
      device.apply({ ambientLight: 20, attributes: { S14: '20' } });

      expect(device.getState().attributes).toEqual({ ...mockStatus.attributes, S14: '20' });
    });
  });

  describe('before the first full status', () => {
    const SENSORS = { ambientLight: 20, attributes: { S14: '20' } };

    it('should send a power off, since nothing says the purifier is off', async () => {
      device.setPower(Power.Off);
      await vi.advanceTimersByTimeAsync(1000);

      expect(client.setPower).toHaveBeenCalledWith(DEVICE_ID, Power.Off);
    });

    it('should send the mode along with the power', async () => {
      device.setMode(Mode.Auto);
      await vi.advanceTimersByTimeAsync(10_000);

      expect(client.setPower).toHaveBeenCalledWith(DEVICE_ID, Power.On);
      expect(client.setMode).toHaveBeenCalledWith(DEVICE_ID, Mode.Auto);
    });

    it('should send each command once when no status ever arrives', async () => {
      device.setMode(Mode.Auto);
      await vi.advanceTimersByTimeAsync(60_000);

      expect(client.setPower).toHaveBeenCalledTimes(1);
      expect(client.setMode).toHaveBeenCalledTimes(1);
      expect(mockLog.warn).not.toHaveBeenCalled();
    });

    it('should not take sensor readings for the purifier being off', async () => {
      device.apply(SENSORS);
      device.setPower(Power.Off);
      await vi.advanceTimersByTimeAsync(1000);

      expect(device.hasData()).toBe(false);
      expect(device.isReachable()).toBe(false);
      expect(client.setPower).toHaveBeenCalledWith(DEVICE_ID, Power.Off);
    });

    it('should not take the attributes of sensor readings for all the purifier has', () => {
      device.apply(SENSORS);

      expect(device.knowsAttributes()).toBe(false);
    });

    it('should keep the sensor readings for when the full status arrives', () => {
      device.apply({ ...SENSORS, attributes: { S99: '1' } });
      device.apply(mockStatus);

      expect(device.has('S99')).toBe(true);
      expect(device.has('A07')).toBe(true);
    });

    it('should skip a command the purifier already reports, once it has reported', async () => {
      device.apply(mockStatus);
      device.setPower(Power.On);
      await vi.advanceTimersByTimeAsync(10_000);

      expect(client.setPower).not.toHaveBeenCalled();
    });
  });

  describe('reachability', () => {
    it('should not be reachable before any status', () => {
      expect(device.isReachable()).toBe(false);
    });

    it('should be reachable once a status arrives', () => {
      device.apply(mockStatus);
      expect(device.isReachable()).toBe(true);
    });

    it('should follow setReachable', () => {
      device.apply(mockStatus);

      device.setReachable(false);
      expect(device.isReachable()).toBe(false);

      device.setReachable(true);
      expect(device.isReachable()).toBe(true);
    });

    it('should become reachable again when a status arrives', () => {
      device.apply(mockStatus);
      device.setReachable(false);

      device.apply(mockStatus);
      expect(device.isReachable()).toBe(true);
    });
  });

  describe('synchronous getters', () => {
    it('should return state without calling the API', () => {
      device.apply(mockStatus);

      const state = device.getState();
      expect(state.power).toBe(Power.On);
      expect(client.getDeviceStatus).not.toHaveBeenCalled();
    });

    it('should return a copy of state', () => {
      device.apply(mockStatus);

      const state1 = device.getState();
      const state2 = device.getState();
      expect(state1).toEqual(state2);
      expect(state1).not.toBe(state2);
    });
  });

  describe('commands', () => {
    const settle = () => vi.advanceTimersByTimeAsync(60 * 1000);
    const sent = () => [client.setPower, client.setMode, client.setAirflow, client.setPlasmawave, client.setChildLock]
      .flatMap(send => vi.mocked(send).mock.calls.map((call, i) => ({
        command: `${vi.mocked(send).getMockName()}(${call[1]})`,
        order: vi.mocked(send).mock.invocationCallOrder[i],
      })))
      .sort((a, b) => a.order - b.order)
      .map(({ command }) => command);

    beforeEach(() => {
      device.apply(mockStatus);
    });

    it('should show the new value at once and send it after', async () => {
      device.setPlasmawave(Plasmawave.Off);

      expect(device.getPlasmawave()).toBe(Plasmawave.Off);
      expect(listener.changed).toHaveBeenCalledTimes(1);
      expect(client.setPlasmawave).not.toHaveBeenCalled();

      await settle();
      expect(sent()).toEqual(['setPlasmawave(0)']);
      expect(listener.check).toHaveBeenCalledTimes(1);
    });

    it('should send nothing when the purifier is already there', async () => {
      device.setPower(Power.On);
      device.setMode(Mode.Auto);
      await settle();

      expect(sent()).toEqual([]);
    });

    it('should leave Auto before setting a speed', async () => {
      device.setAirflow(Airflow.High);

      expect(device.getMode()).toBe(Mode.Manual);
      expect(device.getAirflow()).toBe(Airflow.High);

      await settle();
      expect(sent()).toEqual(['setMode(02)', 'setAirflow(03)']);
    });

    it('should send only the speed when already in manual', async () => {
      device.apply({ mode: Mode.Manual });
      device.setAirflow(Airflow.High);
      await settle();

      expect(sent()).toEqual(['setAirflow(03)']);
    });

    it('should turn the purifier on first when it is off', async () => {
      device.apply({ power: Power.Off });
      device.setAirflow(Airflow.Sleep);

      expect(device.getPower()).toBe(Power.On);

      await settle();
      expect(sent()).toEqual(['setPower(1)', 'setMode(02)', 'setAirflow(06)']);
    });

    it('should forget a speed when Auto is asked for after it', async () => {
      device.setAirflow(Airflow.High);
      device.setMode(Mode.Auto);
      await settle();

      expect(sent()).toEqual([]);
      expect(device.getAirflow()).toBe(Airflow.Low);
    });

    it('should send only power when turned off after other writes', async () => {
      device.setAirflow(Airflow.High);
      device.setPlasmawave(Plasmawave.Off);
      device.setPower(Power.Off);
      await settle();

      expect(sent()).toEqual(['setPower(0)']);
    });

    it('should not turn the purifier on for a child lock', async () => {
      device.apply({ power: Power.Off });
      device.setChildLock(ChildLock.On);
      await settle();

      expect(sent()).toEqual(['setChildLock(1)']);
    });

    it('should keep showing what was asked for when a report still has the old value', () => {
      device.setPlasmawave(Plasmawave.Off);

      device.apply({ plasmawave: Plasmawave.On, ambientLight: 7 });

      expect(device.getPlasmawave()).toBe(Plasmawave.Off);
      expect(device.getAmbientLight()).toBe(7);
    });

    it('should believe the purifier again once the command is done', async () => {
      device.setPlasmawave(Plasmawave.Off);
      await settle();

      device.apply({ plasmawave: Plasmawave.On });

      expect(device.getPlasmawave()).toBe(Plasmawave.On);
    });

    describe('when no reading follows', () => {
      it('should reset mode and plasmawave on power off', async () => {
        device.setPower(Power.Off);
        await settle();

        expect(device.getPower()).toBe(Power.Off);
        expect(device.getMode()).toBe(Mode.Auto);
        expect(device.getPlasmawave()).toBe(Plasmawave.Off);
      });

      it('should restore plasmawave on power on', async () => {
        device.apply({ power: Power.Off, plasmawave: Plasmawave.Off });
        device.setPower(Power.On);
        await settle();

        expect(device.getPlasmawave()).toBe(Plasmawave.On);
      });

      it('should reset airflow when switching to auto', async () => {
        device.apply({ mode: Mode.Manual, airflow: Airflow.High });
        device.setMode(Mode.Auto);
        await settle();

        expect(device.getAirflow()).toBe(Airflow.Low);
      });

      it('should set plasmawave off when setting sleep', async () => {
        device.setAirflow(Airflow.Sleep);
        await settle();

        expect(device.getPlasmawave()).toBe(Plasmawave.Off);
      });

      it.each([
        ['auto', () => device.setMode(Mode.Auto)],
        ['a speed', () => device.setAirflow(Airflow.Medium)],
      ])('should bring plasmawave back when sleep is left for %s', async (_, leave) => {
        device.setAirflow(Airflow.Sleep);
        await settle();
        leave();
        await settle();

        expect(device.getPlasmawave()).toBe(Plasmawave.On);
      });

      it('should leave plasmawave off after sleep when it was off before', async () => {
        device.apply({ plasmawave: Plasmawave.Off });
        device.setAirflow(Airflow.Sleep);
        await settle();
        device.setMode(Mode.Auto);
        await settle();

        expect(device.getPlasmawave()).toBe(Plasmawave.Off);
      });
    });

    describe('that hit a Winix outage', () => {
      it('should be sent once more after a short wait', async () => {
        vi.mocked(client.setPlasmawave).mockRejectedValueOnce(new UpstreamUnavailableError('HTTP 503'));

        device.setPlasmawave(Plasmawave.Off);
        await settle();

        expect(client.setPlasmawave).toHaveBeenCalledTimes(2);
        expect(device.getPlasmawave()).toBe(Plasmawave.Off);
      });

      it('should go back to the last report and warn when the second try fails too', async () => {
        vi.mocked(client.setPlasmawave).mockRejectedValue(new UpstreamUnavailableError('HTTP 503'));

        device.setPlasmawave(Plasmawave.Off);
        await settle();

        expect(client.setPlasmawave).toHaveBeenCalledTimes(2);
        expect(device.getPlasmawave()).toBe(Plasmawave.On);
        expect(mockLog.warn).toHaveBeenCalledTimes(1);
        expect(listener.changed).toHaveBeenCalledTimes(2);
      });

      it('should not be sent again when Winix is rate limiting', async () => {
        vi.mocked(client.setPlasmawave).mockRejectedValue(new RateLimitError());

        device.setPlasmawave(Plasmawave.Off);
        await settle();

        expect(client.setPlasmawave).toHaveBeenCalledTimes(1);
        expect(device.getPlasmawave()).toBe(Plasmawave.On);
      });
    });
  });

  describe('optional DeviceStatus fields', () => {
    const requiredFieldsOnly = {
      power: Power.On,
      mode: Mode.Auto,
      airflow: Airflow.Low,
      filterHours: 500,
      attributes: { A02: '1', A03: '01', A04: '01', A21: '500' },
    };

    it('should preserve all defaults when a status has only required fields', () => {
      device.apply(requiredFieldsOnly);

      expect(device.getAirQuality()).toBe(AirQuality.Good);
      expect(device.getPlasmawave()).toBe(Plasmawave.Off);
      expect(device.getAmbientLight()).toBe(0);
      expect(device.getPower()).toBe(Power.On);
      expect(device.getFilterHours()).toBe(500);
    });

    it('should handle only airQuality present', () => {
      device.apply({ ...requiredFieldsOnly, airQuality: AirQuality.Poor });

      expect(device.getAirQuality()).toBe(AirQuality.Poor);
      expect(device.getPlasmawave()).toBe(Plasmawave.Off);
      expect(device.getAmbientLight()).toBe(0);
    });

    it('should handle only plasmawave present', () => {
      device.apply({ ...requiredFieldsOnly, plasmawave: Plasmawave.On });

      expect(device.getAirQuality()).toBe(AirQuality.Good);
      expect(device.getPlasmawave()).toBe(Plasmawave.On);
      expect(device.getAmbientLight()).toBe(0);
    });

    it('should handle only ambientLight present', () => {
      device.apply({ ...requiredFieldsOnly, ambientLight: 200 });

      expect(device.getAirQuality()).toBe(AirQuality.Good);
      expect(device.getPlasmawave()).toBe(Plasmawave.Off);
      expect(device.getAmbientLight()).toBe(200);
    });

    it('should handle all optional fields present', () => {
      device.apply({ ...requiredFieldsOnly, airQuality: AirQuality.Fair, plasmawave: Plasmawave.On, ambientLight: 300 });

      expect(device.getAirQuality()).toBe(AirQuality.Fair);
      expect(device.getPlasmawave()).toBe(Plasmawave.On);
      expect(device.getAmbientLight()).toBe(300);
    });

    it('should retain last known values when optional fields disappear', () => {
      device.apply(mockStatus);
      device.apply(requiredFieldsOnly);

      expect(device.getAirQuality()).toBe(AirQuality.Good);
      expect(device.getPlasmawave()).toBe(Plasmawave.On);
      expect(device.getAmbientLight()).toBe(150);
    });

    it('should update when optional fields reappear after being absent', () => {
      device.apply(requiredFieldsOnly);
      device.apply({ ...requiredFieldsOnly, airQuality: AirQuality.Poor, plasmawave: Plasmawave.On, ambientLight: 250 });

      expect(device.getAirQuality()).toBe(AirQuality.Poor);
      expect(device.getPlasmawave()).toBe(Plasmawave.On);
      expect(device.getAmbientLight()).toBe(250);
    });

    it('should include defaults for missing optional fields in state copy', () => {
      device.apply(requiredFieldsOnly);

      const state = device.getState();
      expect(state.airQuality).toBe(AirQuality.Good);
      expect(state.plasmawave).toBe(Plasmawave.Off);
      expect(state.ambientLight).toBe(0);
    });
  });

  describe('with a hold', () => {
    const hold = {
      isOn: vi.fn(), turnOn: vi.fn(), turnOff: vi.fn(), stop: vi.fn(), asked: vi.fn(), reported: vi.fn(), settled: vi.fn(),
    };
    let held: HeldPurifier;
    const settle = () => vi.advanceTimersByTimeAsync(60_000);

    beforeEach(() => {
      device = new Device(DEVICE_ID, mockLog, client, listener, [], undefined, purifier => {
        held = purifier;
        return hold;
      });
    });

    it('should tell it what was asked for', () => {
      device.setAirflow(Airflow.High);

      expect(hold.asked).toHaveBeenCalledWith({ power: Power.On, mode: Mode.Manual, airflow: Airflow.High });
    });

    it('should tell it about every report', () => {
      device.apply(mockStatus);
      device.apply({ airQuality: AirQuality.Poor });

      expect(hold.reported).toHaveBeenCalledTimes(2);
    });

    it('should tell it when the commands are out', async () => {
      device.apply(mockStatus);
      device.setPlasmawave(Plasmawave.Off);
      expect(held.busy()).toBe(true);
      expect(hold.settled).not.toHaveBeenCalled();

      await settle();
      expect(held.busy()).toBe(false);
      expect(hold.settled).toHaveBeenCalledWith([]);
    });

    it('should send what it wants without counting that as asked for', async () => {
      device.apply(mockStatus);
      held.want({ plasmawave: Plasmawave.Off });
      await settle();

      expect(client.setPlasmawave).toHaveBeenCalledWith(DEVICE_ID, Plasmawave.Off);
      expect(hold.asked).not.toHaveBeenCalled();
      expect(hold.settled).toHaveBeenCalledTimes(1);
    });

    it('should not show it settings before the first full status', () => {
      expect(held.current()).toBeUndefined();

      device.apply({ airQuality: AirQuality.Poor });
      expect(held.current()).toBeUndefined();

      device.apply(mockStatus);
      expect(held.current()).toMatchObject({ power: Power.On, mode: Mode.Auto, plasmawave: Plasmawave.On });
    });

    it('should not show it settings while the purifier cannot be reached', () => {
      device.apply(mockStatus);
      device.setReachable(false);
      expect(held.current()).toBeUndefined();

      device.setReachable(true);
      expect(held.current()).toBeDefined();
    });

    it('should stop it when stopped', () => {
      device.stop();

      expect(hold.stop).toHaveBeenCalledTimes(1);
    });
  });

  describe('with a persistent child lock', () => {
    const settle = () => vi.advanceTimersByTimeAsync(60_000);
    const locked = { ...mockStatus, childLock: ChildLock.On };

    beforeEach(() => {
      let state: PersistentLockState | undefined;
      const store = { load: () => state, save: (saved: PersistentLockState | undefined) => void (state = saved) };
      device = new Device(DEVICE_ID, mockLog, client, listener, [], undefined, undefined,
        purifier => new PersistentChildLock(purifier, store, mockLog));
    });

    it('should lock again when the purifier turns off and drops its lock', async () => {
      device.apply(locked);
      device.apply({ power: Power.Off, childLock: ChildLock.Off });
      await settle();

      expect(client.setChildLock).toHaveBeenCalledWith(DEVICE_ID, ChildLock.On);
    });

    it('should lock again when the purifier comes back into reach unlocked', async () => {
      device.apply(locked);
      device.setReachable(false);
      device.setReachable(true);
      device.apply({ power: Power.On, childLock: ChildLock.Off });
      await settle();

      expect(client.setChildLock).toHaveBeenCalledWith(DEVICE_ID, ChildLock.On);
    });

    it('should keep an unlock from the Home app', async () => {
      device.apply(locked);
      device.setChildLock(ChildLock.Off);
      await vi.advanceTimersByTimeAsync(1000);
      device.apply({ power: Power.On, childLock: ChildLock.Off });
      device.apply({ power: Power.Off, childLock: ChildLock.Off });
      await settle();

      expect(client.setChildLock).toHaveBeenCalledTimes(1);
      expect(client.setChildLock).toHaveBeenCalledWith(DEVICE_ID, ChildLock.Off);
    });

    it('should keep an unlock made on the purifier', async () => {
      device.apply(locked);
      device.apply({ power: Power.On, childLock: ChildLock.Off });
      device.apply({ power: Power.Off, childLock: ChildLock.Off });
      await settle();

      expect(client.setChildLock).not.toHaveBeenCalled();
    });

    it('should try again at the next report when Winix fails the lock command', async () => {
      const off = { power: Power.Off, childLock: ChildLock.Off };
      device.apply(locked);
      vi.mocked(client.setChildLock).mockRejectedValue(new Error('HTTP 503'));
      device.apply(off);
      await settle();
      const failedTries = vi.mocked(client.setChildLock).mock.calls.length;
      expect(failedTries).toBeGreaterThan(0);

      vi.mocked(client.setChildLock).mockResolvedValue(undefined as never);
      device.apply(off);
      await settle();

      expect(client.setChildLock).toHaveBeenCalledTimes(failedTries + 1);
      expect(client.setChildLock).toHaveBeenLastCalledWith(DEVICE_ID, ChildLock.On);
    });

    it('should not keep asking a purifier that takes the command and stays unlocked', async () => {
      const off = { power: Power.Off, childLock: ChildLock.Off };
      device.apply(locked);
      device.apply(off);
      await settle();
      const tries = vi.mocked(client.setChildLock).mock.calls.length;

      device.apply(off);
      device.apply(off);
      await settle();

      expect(client.setChildLock).toHaveBeenCalledTimes(tries);
    });

    it('should lock again after it was turned off and on between two reports', async () => {
      device.apply(locked);
      device.setPower(Power.Off);
      await vi.advanceTimersByTimeAsync(1000);
      device.setPower(Power.On);
      await vi.advanceTimersByTimeAsync(1000);
      device.apply({ power: Power.On, childLock: ChildLock.Off });
      await settle();

      expect(client.setChildLock).toHaveBeenCalledWith(DEVICE_ID, ChildLock.On);

      vi.mocked(client.setChildLock).mockClear();
      device.apply({ power: Power.On, childLock: ChildLock.On });
      device.apply({ power: Power.Off, childLock: ChildLock.Off });
      await settle();

      expect(client.setChildLock).toHaveBeenCalledWith(DEVICE_ID, ChildLock.On);
    });

    it('should lock again when turned on with something else between two reports', async () => {
      device.apply(locked);
      device.setPower(Power.Off);
      await vi.advanceTimersByTimeAsync(1000);
      device.setPlasmawave(Plasmawave.On);
      await vi.advanceTimersByTimeAsync(1000);
      device.apply({ power: Power.On, childLock: ChildLock.Off });
      await settle();

      expect(client.setChildLock).toHaveBeenCalledWith(DEVICE_ID, ChildLock.On);
    });

    it('should keep an unlock made on the purifier after a command that leaves the power as it was', async () => {
      device.apply(locked);
      device.setPlasmawave(Plasmawave.On);
      await vi.advanceTimersByTimeAsync(1000);
      device.apply({ power: Power.On, childLock: ChildLock.Off });
      await settle();

      expect(client.setChildLock).not.toHaveBeenCalled();
    });
  });

  it('should have no hold unless given one', () => {
    device.setPower(Power.On);
    device.hold.turnOn();

    expect(device.hold.isOn()).toBe(false);
  });
});
