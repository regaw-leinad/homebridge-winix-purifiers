import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Airflow, Mode, Plasmawave, Power } from 'winix-api';
import {
  drift, HeldPurifier, HeldSettings, HoldSettings, HoldState, HoldStore, SettingsHold,
} from '../../src/control/settings-hold';

const SETTINGS: HoldSettings = { quietMs: 2000, maxFailedRestores: 2, maxRestores: 3, windowMs: 60_000 };
const AUTO: HeldSettings = { power: Power.On, mode: Mode.Auto, airflow: Airflow.Low, plasmawave: Plasmawave.On };
const MANUAL: HeldSettings = { ...AUTO, mode: Mode.Manual, airflow: Airflow.High };

class FakePurifier implements HeldPurifier {
  state: HeldSettings | undefined = { ...AUTO };
  wants: HeldSettings[] = [];
  sending = false;
  hold!: SettingsHold;

  current(): HeldSettings | undefined {
    return this.state;
  }

  busy(): boolean {
    return this.sending;
  }

  want(changes: HeldSettings): void {
    this.wants.push(changes);
    this.sending = true;
  }

  /** A button press, the Winix app, or the purifier itself. */
  report(status: HeldSettings): void {
    Object.assign(this.state!, status);
    this.hold.reported();
  }

  /** The control loop finishes, having changed these. */
  settle(applied: HeldSettings = this.wants.at(-1) ?? {}): void {
    Object.assign(this.state!, applied);
    this.sending = false;
    this.hold.settled();
  }
}

class MemoryStore implements HoldStore {
  constructor(public state?: HoldState) {
  }

  load(): HoldState | undefined {
    return this.state;
  }

  save(state: HoldState | undefined): void {
    this.state = state;
  }
}

describe('SettingsHold', () => {
  let purifier: FakePurifier;
  let store: MemoryStore;
  let hold: SettingsHold;
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

  const create = (saved?: HoldState) => {
    store = new MemoryStore(saved);
    hold = purifier.hold = new SettingsHold(purifier, store, log as never, SETTINGS);
  };
  const quiet = () => vi.advanceTimersByTimeAsync(SETTINGS.quietMs);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    purifier = new FakePurifier();
    create();
  });

  afterEach(() => {
    hold.stop();
    vi.useRealTimers();
  });

  describe('turning on and off', () => {
    it('should be off until turned on', () => {
      expect(hold.isOn()).toBe(false);

      purifier.report({ power: Power.Off });
      expect(purifier.wants).toEqual([]);
    });

    it('should keep the settings the purifier has when turned on', () => {
      hold.turnOn();

      expect(hold.isOn()).toBe(true);
      expect(store.state).toEqual({ held: AUTO });
    });

    it('should keep settings asked for together with it', () => {
      purifier.sending = true;
      hold.turnOn();
      expect(store.state).toEqual({});

      purifier.settle(MANUAL);
      expect(store.state).toEqual({ held: MANUAL });
    });

    it('should wait for the first report when the purifier cannot be reached', () => {
      purifier.state = undefined;
      hold.turnOn();
      expect(store.state).toEqual({});

      purifier.state = { ...MANUAL };
      hold.reported();
      expect(store.state).toEqual({ held: MANUAL });
    });

    it('should forget everything when turned off', async () => {
      hold.turnOn();
      purifier.report({ power: Power.Off });
      hold.turnOff();
      await quiet();

      expect(hold.isOn()).toBe(false);
      expect(store.state).toBeUndefined();
      expect(purifier.wants).toEqual([]);
    });

    it('should carry on after a restart', async () => {
      create({ held: MANUAL });
      expect(hold.isOn()).toBe(true);

      purifier.report({});
      await quiet();
      expect(purifier.wants).toEqual([{ mode: Mode.Manual, airflow: Airflow.High }]);
    });
  });

  describe('a change on the purifier', () => {
    beforeEach(() => hold.turnOn());

    it('should be put back once the purifier has been still for the quiet time', async () => {
      purifier.report({ plasmawave: Plasmawave.Off });

      await vi.advanceTimersByTimeAsync(SETTINGS.quietMs - 1);
      expect(purifier.wants).toEqual([]);

      await vi.advanceTimersByTimeAsync(1);
      expect(purifier.wants).toEqual([{ plasmawave: Plasmawave.On }]);
    });

    it('should put a burst of presses back once', async () => {
      purifier.report({ mode: Mode.Manual, airflow: Airflow.Low });
      await vi.advanceTimersByTimeAsync(1500);
      purifier.report({ airflow: Airflow.Medium });
      await vi.advanceTimersByTimeAsync(1500);
      purifier.report({ airflow: Airflow.High });
      await vi.advanceTimersByTimeAsync(1500);
      expect(purifier.wants).toEqual([]);

      await quiet();
      expect(purifier.wants).toEqual([{ mode: Mode.Auto }]);
    });

    it('should send nothing when the purifier is back before the quiet time ends', async () => {
      purifier.report({ plasmawave: Plasmawave.Off });
      await vi.advanceTimersByTimeAsync(1000);
      purifier.report({ plasmawave: Plasmawave.On });
      await quiet();

      expect(purifier.wants).toEqual([]);
    });

    it('should leave the fan speed to the purifier in auto', async () => {
      purifier.report({ airflow: Airflow.Turbo });
      await quiet();

      expect(purifier.wants).toEqual([]);
    });

    it('should put the fan speed back in manual', async () => {
      hold.turnOff();
      purifier.state = { ...MANUAL };
      hold.turnOn();

      purifier.report({ airflow: Airflow.Low });
      await quiet();
      expect(purifier.wants).toEqual([{ airflow: Airflow.High }]);
    });

    it('should ask for everything when turned off, since an off purifier reports other settings', async () => {
      purifier.report({ power: Power.Off, plasmawave: Plasmawave.Off });
      await quiet();

      expect(purifier.wants).toEqual([{ power: Power.On, mode: Mode.Auto, plasmawave: Plasmawave.On }]);
    });

    it('should only turn the purifier back off when off is what it keeps', async () => {
      hold.turnOff();
      purifier.state = { power: Power.Off, mode: Mode.Auto, airflow: Airflow.Low, plasmawave: Plasmawave.Off };
      hold.turnOn();

      purifier.report({ power: Power.On, plasmawave: Plasmawave.On });
      await quiet();
      expect(purifier.wants).toEqual([{ power: Power.Off }]);
    });

    it('should not act while the purifier cannot be reached', async () => {
      purifier.report({ plasmawave: Plasmawave.Off });
      purifier.state = undefined;
      await quiet();

      expect(purifier.wants).toEqual([]);
    });

    it('should put back a second change after the first', async () => {
      purifier.report({ plasmawave: Plasmawave.Off });
      await quiet();
      purifier.settle();

      purifier.report({ power: Power.Off });
      await quiet();
      expect(purifier.wants).toHaveLength(2);
    });
  });

  describe('a change asked for through the plugin', () => {
    beforeEach(() => hold.turnOn());

    it('should become what is kept', async () => {
      hold.asked();
      purifier.sending = true;
      purifier.report({ mode: Mode.Manual });
      purifier.settle({ mode: Mode.Manual, airflow: Airflow.High });
      await quiet();

      expect(store.state).toEqual({ held: MANUAL });
      expect(purifier.wants).toEqual([]);
    });

    it('should cancel a restore that was waiting', async () => {
      purifier.report({ plasmawave: Plasmawave.Off });
      hold.asked();
      purifier.sending = true;
      await quiet();
      purifier.settle({});

      expect(purifier.wants).toEqual([]);
      expect(store.state?.held?.plasmawave).toBe(Plasmawave.Off);
    });
  });

  describe('a purifier that will not go back', () => {
    beforeEach(() => hold.turnOn());

    it('should try again, then keep what the purifier reports', async () => {
      purifier.report({ plasmawave: Plasmawave.Off });
      await quiet();
      purifier.settle({});
      expect(log.warn).not.toHaveBeenCalled();

      await quiet();
      expect(purifier.wants).toHaveLength(2);
      purifier.settle({});

      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('could not put back plasmawave'));
      expect(store.state?.held?.plasmawave).toBe(Plasmawave.Off);
      await quiet();
      expect(purifier.wants).toHaveLength(2);
    });
  });

  describe('buttons pressed over and over', () => {
    beforeEach(() => hold.turnOn());

    const pressAndRestore = async () => {
      purifier.report({ plasmawave: Plasmawave.Off });
      await quiet();
      if (purifier.busy()) {
        purifier.settle();
      }
    };

    it('should rest after too many restores, then put the settings back', async () => {
      for (let press = 0; press < SETTINGS.maxRestores; press++) {
        await pressAndRestore();
      }
      expect(purifier.wants).toHaveLength(SETTINGS.maxRestores);

      await pressAndRestore();
      expect(purifier.wants).toHaveLength(SETTINGS.maxRestores);
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('resting'));

      await vi.advanceTimersByTimeAsync(SETTINGS.windowMs);
      expect(purifier.wants).toHaveLength(SETTINGS.maxRestores + 1);
    });

    it('should never rest when the restores are spread over time', async () => {
      for (let press = 0; press < SETTINGS.maxRestores * 3; press++) {
        await pressAndRestore();
        await vi.advanceTimersByTimeAsync(SETTINGS.windowMs / 2);
      }

      expect(purifier.wants).toHaveLength(SETTINGS.maxRestores * 3);
      expect(log.warn).not.toHaveBeenCalled();
    });

    it('should end a rest when turned off and on', async () => {
      for (let press = 0; press <= SETTINGS.maxRestores; press++) {
        await pressAndRestore();
      }
      purifier.report({ plasmawave: Plasmawave.On });

      hold.turnOff();
      hold.turnOn();
      await pressAndRestore();

      expect(purifier.wants).toHaveLength(SETTINGS.maxRestores + 1);
    });
  });

  describe('edges', () => {
    it('should keep the first settings when turned on twice', () => {
      hold.turnOn();
      purifier.state!.plasmawave = Plasmawave.Off;
      hold.turnOn();

      expect(store.state).toEqual({ held: AUTO });
    });

    it('should keep the first report after a restart that had nothing kept yet', () => {
      create({});
      expect(hold.isOn()).toBe(true);

      purifier.report({});
      expect(store.state).toEqual({ held: AUTO });
    });

    it('should do nothing more when turned off while putting settings back', async () => {
      hold.turnOn();
      purifier.report({ plasmawave: Plasmawave.Off });
      await quiet();
      hold.turnOff();
      purifier.settle({});
      await quiet();

      expect(purifier.wants).toHaveLength(1);
      expect(store.state).toBeUndefined();
    });

    it('should cancel a waiting restore when stopped', async () => {
      hold.turnOn();
      purifier.report({ plasmawave: Plasmawave.Off });
      hold.stop();
      await quiet();

      expect(purifier.wants).toEqual([]);
      expect(hold.isOn()).toBe(true);
    });

    it('should not start another restore from reports that arrive during one', async () => {
      hold.turnOn();
      purifier.report({ power: Power.Off, plasmawave: Plasmawave.Off });
      await quiet();
      purifier.report({ power: Power.On });
      await quiet();

      expect(purifier.wants).toHaveLength(1);
    });

    it('should put back a press made during a restore next', async () => {
      hold.turnOn();
      purifier.report({ plasmawave: Plasmawave.Off });
      await quiet();
      purifier.report({ mode: Mode.Manual });
      purifier.settle();
      await quiet();

      expect(purifier.wants).toEqual([{ plasmawave: Plasmawave.On }, { mode: Mode.Auto }]);
    });

    it('should keep what was asked for during a restore', async () => {
      hold.turnOn();
      purifier.report({ plasmawave: Plasmawave.Off });
      await quiet();
      hold.asked();
      purifier.settle({ mode: Mode.Manual, airflow: Airflow.High });
      await quiet();

      expect(store.state).toEqual({ held: { ...MANUAL, plasmawave: Plasmawave.Off } });
      expect(purifier.wants).toHaveLength(1);
      expect(log.warn).not.toHaveBeenCalled();
    });

    it('should keep the settings when a restore lands on the second try', async () => {
      hold.turnOn();
      purifier.report({ plasmawave: Plasmawave.Off });
      await quiet();
      purifier.settle({});
      await quiet();
      purifier.settle();

      expect(purifier.wants).toHaveLength(2);
      expect(store.state).toEqual({ held: AUTO });
      expect(log.warn).not.toHaveBeenCalled();
    });

    it('should put the change back once the purifier can be reached again', async () => {
      hold.turnOn();
      purifier.report({ plasmawave: Plasmawave.Off });
      const unreachable = purifier.state;
      purifier.state = undefined;
      await quiet();
      expect(purifier.wants).toEqual([]);

      purifier.state = unreachable;
      hold.reported();
      await quiet();
      expect(purifier.wants).toEqual([{ plasmawave: Plasmawave.On }]);
    });

    it('should ignore a settle it did not cause', () => {
      hold.turnOn();
      purifier.state!.plasmawave = Plasmawave.Off;
      hold.settled();

      expect(store.state).toEqual({ held: AUTO });
    });
  });
});

describe('drift', () => {
  const OFF: HeldSettings = { ...AUTO, power: Power.Off, plasmawave: Plasmawave.Off };

  it.each<[string, HeldSettings, HeldSettings, HeldSettings]>([
    ['nothing changed', AUTO, AUTO, {}],
    ['auto picks its speed', AUTO, { ...AUTO, airflow: Airflow.Turbo }, {}],
    ['auto to manual', AUTO, MANUAL, { mode: Mode.Auto }],
    ['manual speed', MANUAL, { ...MANUAL, airflow: Airflow.Sleep }, { airflow: Airflow.High }],
    ['manual to auto', MANUAL, AUTO, { mode: Mode.Manual, airflow: Airflow.High }],
    ['plasmawave', AUTO, { ...AUTO, plasmawave: Plasmawave.Off }, { plasmawave: Plasmawave.On }],
    ['turned off in auto', AUTO, OFF, { power: Power.On, mode: Mode.Auto, plasmawave: Plasmawave.On }],
    ['turned off in manual', MANUAL, { ...MANUAL, power: Power.Off }, MANUAL],
    ['kept off', OFF, OFF, {}],
    ['turned on', OFF, MANUAL, { power: Power.Off }],
    ['a purifier without plasmawave', { power: Power.On, mode: Mode.Auto }, { ...AUTO, plasmawave: Plasmawave.Off }, {}],
    ['nothing kept', {}, AUTO, {}],
  ])('%s', (_, held, current, expected) => {
    expect(drift(held, current)).toEqual(expected);
  });
});
