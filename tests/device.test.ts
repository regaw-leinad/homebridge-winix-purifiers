import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Airflow, AirQuality, Mode, Plasmawave, Power, RateLimitError, WinixClient } from 'winix-api';
import { Device } from '../src/device';

vi.mock('winix-api', async () => {
  const enums = {
    Power: { Off: '0', On: '1' },
    Mode: { Auto: '01', Manual: '02' },
    Airflow: { Low: '01', Medium: '02', High: '03', Turbo: '05', Sleep: '06' },
    AirQuality: { Good: '01', Fair: '02', Poor: '03' },
    Plasmawave: { Off: '0', On: '1' },
  };

  class RateLimitError extends Error {
    constructor(public readonly retryAfterMs?: number) {
      super('Rate limited by Winix API');
      this.name = 'RateLimitError';
    }
  }

  const WinixClient = vi.fn().mockImplementation(() => ({
    getDeviceStatus: vi.fn(),
    setPower: vi.fn(),
    setMode: vi.fn(),
    setAirflow: vi.fn(),
    setPlasmawave: vi.fn(),
  }));

  return { ...enums, WinixClient, RateLimitError };
});

const mockLog = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
} as any;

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
    device = new Device(DEVICE_ID, mockLog, client);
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

  describe('setPower', () => {
    it('should call API and update state', async () => {
      await device.setPower(Power.On);
      expect(client.setPower).toHaveBeenCalledWith(DEVICE_ID, Power.On);
      expect(device.getPower()).toBe(Power.On);
    });

    it('should skip if no change', async () => {
      expect(device.getPower()).toBe(Power.Off);
      await device.setPower(Power.Off);
      expect(client.setPower).not.toHaveBeenCalled();
    });

    it('should reset mode and plasmawave on power off', async () => {
      device.apply(mockStatus);

      await device.setPower(Power.Off);
      expect(device.getMode()).toBe(Mode.Auto);
      expect(device.getPlasmawave()).toBe(Plasmawave.Off);
    });

    it('should restore plasmawave on power on', async () => {
      await device.setPower(Power.On);
      expect(device.getPlasmawave()).toBe(Plasmawave.On);
    });

    it('should leave state unchanged when the command is rate limited', async () => {
      device.apply(mockStatus);

      vi.mocked(client.setPower).mockRejectedValue(new RateLimitError());
      await expect(device.setPower(Power.Off)).rejects.toThrow(RateLimitError);

      expect(device.getPower()).toBe(Power.On);
    });
  });

  describe('setMode', () => {
    beforeEach(() => {
      device.apply(mockStatus);
    });

    it('should call API and update state', async () => {
      await device.setMode(Mode.Manual);
      expect(client.setMode).toHaveBeenCalledWith(DEVICE_ID, Mode.Manual);
      expect(device.getMode()).toBe(Mode.Manual);
    });

    it('should reset airflow when switching to auto', async () => {
      await device.setMode(Mode.Manual);
      vi.clearAllMocks();

      const switching = device.setMode(Mode.Auto);
      await vi.advanceTimersByTimeAsync(1500);
      await switching;
      expect(device.getAirflow()).toBe(Airflow.Low);
    });
  });

  describe('commands sent close together', () => {
    beforeEach(() => {
      device.apply({ ...mockStatus, mode: Mode.Manual, airflow: Airflow.Sleep, plasmawave: Plasmawave.Off });
    });

    it('should send them one at a time, in order, with a gap between', async () => {
      const sent: string[] = [];
      vi.mocked(client.setPlasmawave).mockImplementation(async () => {
        sent.push('plasmawave');
        return {} as never;
      });
      vi.mocked(client.setMode).mockImplementation(async () => {
        sent.push('mode');
        return {} as never;
      });

      const plasmawave = device.setPlasmawave(Plasmawave.On);
      const auto = device.setMode(Mode.Auto);

      await vi.advanceTimersByTimeAsync(1499);
      expect(sent).toEqual(['plasmawave']);

      await vi.advanceTimersByTimeAsync(1);
      await Promise.all([plasmawave, auto]);
      expect(sent).toEqual(['plasmawave', 'mode']);
      expect(device.getMode()).toBe(Mode.Auto);
      expect(device.getPlasmawave()).toBe(Plasmawave.On);
    });

    it('should not wait when the last command was long enough ago', async () => {
      await device.setPlasmawave(Plasmawave.On);
      await vi.advanceTimersByTimeAsync(1500);

      await device.setMode(Mode.Auto);

      expect(client.setMode).toHaveBeenCalledWith(DEVICE_ID, Mode.Auto);
    });

    it('should keep going after a command fails', async () => {
      vi.mocked(client.setPlasmawave).mockRejectedValueOnce(new Error('boom'));

      const plasmawave = device.setPlasmawave(Plasmawave.On);
      const auto = device.setMode(Mode.Auto);
      const outcome = plasmawave.catch((e: Error) => e.message);
      await vi.advanceTimersByTimeAsync(1500);

      expect(await outcome).toBe('boom');
      await auto;
      expect(device.getPlasmawave()).toBe(Plasmawave.Off);
      expect(device.getMode()).toBe(Mode.Auto);
    });

    it('should decide whether a command is needed when its turn comes', async () => {
      const toAuto = device.setMode(Mode.Auto);
      const toAutoAgain = device.setMode(Mode.Auto);
      await vi.advanceTimersByTimeAsync(1500);
      await Promise.all([toAuto, toAutoAgain]);

      expect(client.setMode).toHaveBeenCalledTimes(1);
    });
  });

  describe('setAirflow', () => {
    beforeEach(() => {
      device.apply({ ...mockStatus, mode: Mode.Manual });
    });

    it('should call API and update state when already in manual', async () => {
      await device.setAirflow(Airflow.High);
      expect(client.setAirflow).toHaveBeenCalledWith(DEVICE_ID, Airflow.High);
      expect(device.getAirflow()).toBe(Airflow.High);
      expect(client.setMode).not.toHaveBeenCalled();
    });

    it('should switch to manual mode with delay before setting airflow', async () => {
      device.apply(mockStatus);

      const setAirflowPromise = device.setAirflow(Airflow.High);
      await vi.advanceTimersByTimeAsync(1500);
      await setAirflowPromise;

      expect(client.setMode).toHaveBeenCalledWith(DEVICE_ID, Mode.Manual);
      expect(client.setAirflow).toHaveBeenCalledWith(DEVICE_ID, Airflow.High);
    });

    it('should set plasmawave off when setting sleep', async () => {
      await device.setAirflow(Airflow.Sleep);
      expect(device.getPlasmawave()).toBe(Plasmawave.Off);
    });
  });

  describe('setPlasmawave', () => {
    beforeEach(() => {
      device.apply(mockStatus);
    });

    it('should call API and update state', async () => {
      await device.setPlasmawave(Plasmawave.Off);
      expect(client.setPlasmawave).toHaveBeenCalledWith(DEVICE_ID, Plasmawave.Off);
      expect(device.getPlasmawave()).toBe(Plasmawave.Off);
    });
  });

  describe('reports that arrive around a command', () => {
    beforeEach(() => {
      device.apply(mockStatus);
    });

    it('should keep the commanded speed when the switch to manual reports the old one', async () => {
      const setting = device.setAirflow(Airflow.Turbo);
      await vi.advanceTimersByTimeAsync(0);

      device.apply({ mode: Mode.Manual, airflow: Airflow.Low });
      expect(device.getMode()).toBe(Mode.Manual);
      expect(device.getAirflow()).toBe(Airflow.Turbo);

      await vi.advanceTimersByTimeAsync(1500);
      await setting;
      expect(device.getAirflow()).toBe(Airflow.Turbo);
    });

    it('should ignore a report of the previous value right after a command', async () => {
      await device.setPlasmawave(Plasmawave.Off);

      device.apply({ plasmawave: Plasmawave.On, ambientLight: 7 });

      expect(device.getPlasmawave()).toBe(Plasmawave.Off);
      expect(device.getAmbientLight()).toBe(7);
    });

    it('should believe the purifier again once the command has had time to settle', async () => {
      await device.setPlasmawave(Plasmawave.Off);
      await vi.advanceTimersByTimeAsync(2500);

      device.apply({ plasmawave: Plasmawave.On });

      expect(device.getPlasmawave()).toBe(Plasmawave.On);
    });

    it('should believe the purifier straight away after it confirms the command', async () => {
      await device.setPlasmawave(Plasmawave.Off);

      device.apply({ plasmawave: Plasmawave.Off });
      device.apply({ plasmawave: Plasmawave.On });

      expect(device.getPlasmawave()).toBe(Plasmawave.On);
    });

    it('should believe the purifier straight away when the command fails', async () => {
      vi.mocked(client.setPlasmawave).mockRejectedValue(new RateLimitError());
      await expect(device.setPlasmawave(Plasmawave.Off)).rejects.toThrow(RateLimitError);
      expect(device.getPlasmawave()).toBe(Plasmawave.On);

      device.apply({ plasmawave: Plasmawave.Off });

      expect(device.getPlasmawave()).toBe(Plasmawave.Off);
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
});
