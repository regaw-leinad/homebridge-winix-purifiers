import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Airflow, Mode, Plasmawave, Power, RateLimitError } from 'winix-api';
import { Control, ControlLoop, Controls, ControlSettings, Purifier } from '../../src/control/control-loop';

const SETTINGS: ControlSettings = { startDelayMs: 250, reportTimeoutMs: 3000, checkTimeoutMs: 6000, maxAttempts: 3 };
const REPORT_MS = 500;

type Behavior = 'reports' | 'silent' | 'drops' | 'fails';

class FakePurifier implements Purifier {
  state: Partial<Controls> = { power: Power.On, mode: Mode.Auto, airflow: Airflow.Low, plasmawave: Plasmawave.On };
  sends: string[] = [];
  assumed: string[] = [];
  behavior: Behavior = 'reports';
  error: Error = new Error('boom');
  loop!: ControlLoop;

  reported(): Partial<Controls> {
    return this.state;
  }

  async send(control: Control, value: Controls[Control]): Promise<void> {
    this.sends.push(`${control}=${value}`);
    if (this.behavior === 'fails') {
      throw this.error;
    }
    if (this.behavior === 'reports') {
      setTimeout(() => this.report({ [control]: value }), REPORT_MS);
    }
  }

  assume(control: Control, value: Controls[Control]): void {
    this.assumed.push(`${control}=${value}`);
    Object.assign(this.state, { [control]: value });
  }

  report(status: Partial<Controls>): void {
    Object.assign(this.state, status);
    this.loop.reported(Object.keys(status));
  }
}

describe('ControlLoop', () => {
  let purifier: FakePurifier;
  let loop: ControlLoop;
  const listener = { changed: vi.fn(), check: vi.fn(), settled: vi.fn() };
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    purifier = new FakePurifier();
    loop = purifier.loop = new ControlLoop(purifier, listener, log as any, SETTINGS);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const settle = () => vi.advanceTimersByTimeAsync(60 * 1000);

  describe('when it is done', () => {
    it('should be busy from the ask until the purifier matches, then say it has settled', async () => {
      expect(loop.busy()).toBe(false);

      loop.want({ airflow: Airflow.High });
      expect(loop.busy()).toBe(true);
      await vi.advanceTimersByTimeAsync(SETTINGS.startDelayMs);
      expect(loop.busy()).toBe(true);
      expect(listener.settled).not.toHaveBeenCalled();

      await settle();
      expect(loop.busy()).toBe(false);
      expect(listener.settled).toHaveBeenCalledTimes(1);
    });

    it('should settle with nothing refused when the purifier took everything', async () => {
      loop.want({ mode: Mode.Manual, airflow: Airflow.High });
      await settle();

      expect(listener.settled).toHaveBeenCalledTimes(1);
      expect(listener.settled).toHaveBeenCalledWith([], false);
    });

    it('should say which controls the purifier kept its own value for', async () => {
      purifier.behavior = 'drops';
      listener.check.mockImplementation(() => setTimeout(() => purifier.report({ airflow: Airflow.Low }), 100));
      loop.want({ airflow: Airflow.High, plasmawave: Plasmawave.Off });
      await vi.advanceTimersByTimeAsync(SETTINGS.startDelayMs);
      purifier.report({ plasmawave: Plasmawave.Off });
      await settle();
      listener.check.mockReset();

      expect(purifier.sends.filter(send => send === 'airflow=03')).toHaveLength(SETTINGS.maxAttempts);
      expect(listener.settled).toHaveBeenCalledTimes(1);
      expect(listener.settled).toHaveBeenCalledWith(['airflow'], false);
    });

    it('should say a command could not be sent, with nothing refused', async () => {
      purifier.behavior = 'fails';
      loop.want({ airflow: Airflow.High });
      await settle();

      expect(listener.settled).toHaveBeenCalledWith([], true);
    });

    it('should not carry a failure over to the next round', async () => {
      purifier.behavior = 'fails';
      loop.want({ airflow: Airflow.High });
      await settle();
      purifier.behavior = 'reports';
      loop.want({ airflow: Airflow.High });
      await settle();

      expect(listener.settled).toHaveBeenLastCalledWith([], false);
    });

    it('should not settle once it is stopped', async () => {
      purifier.behavior = 'silent';
      loop.want({ airflow: Airflow.High });
      await vi.advanceTimersByTimeAsync(SETTINGS.startDelayMs);
      loop.stop();
      await settle();

      expect(listener.settled).not.toHaveBeenCalled();
    });

    it('should not be busy after it is stopped before sending', () => {
      loop.want({ airflow: Airflow.High });
      loop.stop();

      expect(loop.busy()).toBe(false);
    });
  });

  describe('what it shows', () => {
    it('should hold what was asked for until the purifier reports it', async () => {
      loop.want({ airflow: Airflow.High });

      expect(loop.wanted()).toEqual({ airflow: Airflow.High });
      expect(listener.changed).toHaveBeenCalledTimes(1);

      await settle();
      expect(loop.wanted()).toEqual({});
      expect(purifier.state.airflow).toBe(Airflow.High);
    });
  });

  describe('when it sends', () => {
    it('should send nothing until writes have stopped arriving', async () => {
      loop.want({ airflow: Airflow.Medium });
      await vi.advanceTimersByTimeAsync(200);
      loop.want({ airflow: Airflow.High });
      await vi.advanceTimersByTimeAsync(200);

      expect(purifier.sends).toEqual([]);

      await vi.advanceTimersByTimeAsync(50);
      expect(purifier.sends).toEqual(['airflow=03']);
    });

    it('should send one command for a burst of slider writes', async () => {
      [Airflow.Low, Airflow.Medium, Airflow.Medium, Airflow.High, Airflow.Turbo, Airflow.Turbo, Airflow.High]
        .forEach(airflow => loop.want({ airflow }));
      await settle();

      expect(purifier.sends).toEqual(['airflow=03']);
    });

    it('should send nothing when the purifier is already there', async () => {
      loop.want({ power: Power.On, mode: Mode.Auto });
      await settle();

      expect(purifier.sends).toEqual([]);
      expect(listener.check).not.toHaveBeenCalled();
      expect(loop.wanted()).toEqual({});
    });

    it('should send power, then mode, then speed, whatever order they were asked in', async () => {
      purifier.state = { power: Power.Off, mode: Mode.Auto, airflow: Airflow.Low, plasmawave: Plasmawave.Off };
      loop.want({ plasmawave: Plasmawave.On });
      loop.want({ airflow: Airflow.High });
      loop.want({ mode: Mode.Manual });
      loop.want({ power: Power.On });
      await settle();

      expect(purifier.sends).toEqual(['power=1', 'mode=02', 'airflow=03', 'plasmawave=1']);
    });

    it('should wait for the report before sending the next command', async () => {
      loop.want({ mode: Mode.Manual, airflow: Airflow.High });
      await vi.advanceTimersByTimeAsync(SETTINGS.startDelayMs + REPORT_MS - 1);
      expect(purifier.sends).toEqual(['mode=02']);

      await vi.advanceTimersByTimeAsync(1);
      expect(purifier.sends).toEqual(['mode=02', 'airflow=03']);
    });

    it('should use the latest value when a write arrives while it is busy', async () => {
      loop.want({ mode: Mode.Manual, airflow: Airflow.Medium });
      await vi.advanceTimersByTimeAsync(SETTINGS.startDelayMs + 100);
      loop.want({ airflow: Airflow.Turbo });
      await settle();

      expect(purifier.sends).toEqual(['mode=02', 'airflow=05']);
    });

    it('should ask for one fresh reading once the commands are out', async () => {
      loop.want({ mode: Mode.Manual, airflow: Airflow.High });
      await settle();

      expect(listener.check).toHaveBeenCalledTimes(1);
      expect(loop.wanted()).toEqual({});
    });

    it('should send nothing after stop', async () => {
      loop.want({ airflow: Airflow.High });
      loop.stop();
      await settle();

      expect(purifier.sends).toEqual([]);
    });
  });

  describe('when the purifier reports another value', () => {
    it('should keep waiting, since that report may predate the command', async () => {
      purifier.behavior = 'drops';
      loop.want({ airflow: Airflow.High });
      await vi.advanceTimersByTimeAsync(SETTINGS.startDelayMs);
      purifier.report({ airflow: Airflow.Low });
      await vi.advanceTimersByTimeAsync(100);
      purifier.report({ airflow: Airflow.High });
      await settle();

      expect(purifier.sends).toEqual(['airflow=03']);
      expect(purifier.assumed).toEqual([]);
    });

    it('should send the command again when the fresh reading still shows it', async () => {
      purifier.behavior = 'drops';
      loop.want({ airflow: Airflow.High });
      await vi.advanceTimersByTimeAsync(SETTINGS.startDelayMs);
      purifier.report({ airflow: Airflow.Low });
      await vi.advanceTimersByTimeAsync(SETTINGS.reportTimeoutMs);
      expect(listener.check).toHaveBeenCalledTimes(1);

      purifier.behavior = 'reports';
      purifier.report({ airflow: Airflow.Low });
      await settle();

      expect(purifier.sends).toEqual(['airflow=03', 'airflow=03']);
      expect(purifier.state.airflow).toBe(Airflow.High);
    });

    it('should send the change a command caused on its own back', async () => {
      purifier.state = { power: Power.Off, mode: Mode.Auto, airflow: Airflow.Low, plasmawave: Plasmawave.Off };
      purifier.send = async (control, value) => {
        purifier.sends.push(`${control}=${value}`);
        const extra = control === 'power' ? { plasmawave: Plasmawave.On } : {};
        setTimeout(() => purifier.report({ [control]: value, ...extra }), REPORT_MS);
      };
      loop.want({ power: Power.On, plasmawave: Plasmawave.Off });
      await settle();

      expect(purifier.sends).toEqual(['power=1', 'plasmawave=0']);
    });

    it('should give up after the last try, warn, and show what the purifier reports', async () => {
      purifier.behavior = 'drops';
      loop.want({ airflow: Airflow.High });
      await vi.advanceTimersByTimeAsync(SETTINGS.startDelayMs);
      for (let i = 0; i < SETTINGS.maxAttempts; i++) {
        await vi.advanceTimersByTimeAsync(SETTINGS.reportTimeoutMs);
        purifier.report({ airflow: Airflow.Low });
      }
      await settle();

      expect(purifier.sends).toEqual(['airflow=03', 'airflow=03', 'airflow=03']);
      expect(log.warn).toHaveBeenCalledTimes(1);
      expect(loop.wanted()).toEqual({});
      expect(purifier.state.airflow).toBe(Airflow.Low);
      expect(listener.changed).toHaveBeenCalledTimes(2);
    });
  });

  describe('when no report follows a command', () => {
    beforeEach(() => {
      purifier.behavior = 'silent';
    });

    it('should send the next command once the wait runs out', async () => {
      loop.want({ mode: Mode.Manual, airflow: Airflow.High });
      await vi.advanceTimersByTimeAsync(SETTINGS.startDelayMs + SETTINGS.reportTimeoutMs - 1);
      expect(purifier.sends).toEqual(['mode=02']);

      await vi.advanceTimersByTimeAsync(1);
      expect(purifier.sends).toEqual(['mode=02', 'airflow=03']);
    });

    it('should keep showing what was asked for while it waits for the fresh reading', async () => {
      loop.want({ airflow: Airflow.High });
      await vi.advanceTimersByTimeAsync(SETTINGS.startDelayMs + SETTINGS.reportTimeoutMs);

      expect(listener.check).toHaveBeenCalledTimes(1);
      expect(loop.wanted()).toEqual({ airflow: Airflow.High });
    });

    it('should stop there when the fresh reading agrees', async () => {
      loop.want({ airflow: Airflow.High });
      await vi.advanceTimersByTimeAsync(SETTINGS.startDelayMs + SETTINGS.reportTimeoutMs);
      purifier.report({ airflow: Airflow.High });
      await settle();

      expect(purifier.sends).toEqual(['airflow=03']);
      expect(purifier.assumed).toEqual([]);
      expect(loop.wanted()).toEqual({});
    });

    it('should send the command again when the fresh reading disagrees', async () => {
      loop.want({ airflow: Airflow.High });
      await vi.advanceTimersByTimeAsync(SETTINGS.startDelayMs + SETTINGS.reportTimeoutMs);
      purifier.behavior = 'reports';
      purifier.report({ airflow: Airflow.Low });
      await settle();

      expect(purifier.sends).toEqual(['airflow=03', 'airflow=03']);
      expect(purifier.state.airflow).toBe(Airflow.High);
    });

    it('should take the commands as applied when no reading comes at all', async () => {
      loop.want({ mode: Mode.Manual, airflow: Airflow.High });
      await settle();

      expect(purifier.sends).toEqual(['mode=02', 'airflow=03']);
      expect(purifier.assumed).toEqual(['mode=02', 'airflow=03']);
      expect(loop.wanted()).toEqual({});
    });
  });

  describe('when Winix rejects a command', () => {
    beforeEach(() => {
      purifier.behavior = 'fails';
    });

    it('should drop everything that was asked for and show what the purifier reports', async () => {
      loop.want({ mode: Mode.Manual, airflow: Airflow.High });
      await settle();

      expect(purifier.sends).toEqual(['mode=02']);
      expect(loop.wanted()).toEqual({});
      expect(listener.changed).toHaveBeenCalledTimes(2);
      expect(listener.check).toHaveBeenCalledTimes(1);
    });

    it('should keep a command that went out before the rejected one', async () => {
      purifier.send = async (control, value) => {
        purifier.sends.push(`${control}=${value}`);
        if (control === 'airflow') {
          throw new Error('boom');
        }
      };
      loop.want({ mode: Mode.Manual, airflow: Airflow.High });
      await settle();

      expect(purifier.assumed).toEqual(['mode=02']);
      expect(purifier.state.mode).toBe(Mode.Manual);
      expect(purifier.state.airflow).toBe(Airflow.Low);
    });

    it('should log an unexpected failure as an error', async () => {
      loop.want({ airflow: Airflow.High });
      await settle();

      expect(log.error).toHaveBeenCalledWith('error setting airflow:', 'boom');
      expect(log.warn).not.toHaveBeenCalled();
    });

    it('should log rate limiting as a warning', async () => {
      purifier.error = new RateLimitError();
      loop.want({ airflow: Airflow.High });
      await settle();

      expect(log.warn).toHaveBeenCalledTimes(1);
      expect(log.error).not.toHaveBeenCalled();
    });

    it('should work again for the next write', async () => {
      loop.want({ airflow: Airflow.High });
      await settle();
      purifier.behavior = 'reports';
      loop.want({ airflow: Airflow.Turbo });
      await settle();

      expect(purifier.sends).toEqual(['airflow=03', 'airflow=05']);
      expect(purifier.state.airflow).toBe(Airflow.Turbo);
    });
  });
});
