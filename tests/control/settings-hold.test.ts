import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Airflow, Mode, Plasmawave, Power } from 'winix-api';
import { Controls } from '../../src/control/control-loop';
import {
  drift, HeldPurifier, HeldSettings, HoldSettings, HoldState, HoldStore, NO_HOLD, SettingsHold,
} from '../../src/control/settings-hold';

const SETTINGS: HoldSettings = { quietMs: 2000, maxRefusals: 2, maxRestores: 3, windowMs: 60_000 };
const AUTO: HeldSettings = { power: Power.On, mode: Mode.Auto, airflow: Airflow.Low, plasmawave: Plasmawave.On };
const MANUAL: HeldSettings = { ...AUTO, mode: Mode.Manual, airflow: Airflow.High };
const OFF: HeldSettings = { ...AUTO, power: Power.Off, plasmawave: Plasmawave.Off };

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
  report(status: HeldSettings = {}): void {
    Object.assign(this.state!, status);
    this.hold.reported();
  }

  /** The Home app, a scene or an automation. */
  ask(changes: Partial<Controls>): void {
    this.hold.asked(changes);
    this.sending = true;
  }

  /** The control loop finishes, having changed these. Without any, the last restore worked. */
  settle(applied: HeldSettings = this.wants.at(-1) ?? {}, refused: string[] = []): void {
    if (this.state) {
      Object.assign(this.state, applied);
    }
    this.sending = false;
    this.hold.settled(refused);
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
  const warnings = () => log.warn.mock.calls.map(call => call.join(' '));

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
    it('should be off until turned on', async () => {
      expect(hold.isOn()).toBe(false);

      purifier.report({ power: Power.Off });
      await quiet();
      expect(purifier.wants).toEqual([]);
      expect(store.state).toBeUndefined();
    });

    it('should keep the settings the purifier has when turned on', () => {
      hold.turnOn();

      expect(hold.isOn()).toBe(true);
      expect(store.state).toEqual({ held: AUTO });
    });

    it('should keep only the settings it holds', () => {
      Object.assign(purifier.state!, { brightness: '70', airQuality: '01' });
      hold.turnOn();

      expect(store.state).toEqual({ held: AUTO });
    });

    it('should keep the first settings when turned on twice', () => {
      hold.turnOn();
      purifier.state!.plasmawave = Plasmawave.Off;
      hold.turnOn();

      expect(store.state).toEqual({ held: AUTO });
    });

    it('should keep settings asked for together with it', async () => {
      purifier.sending = true;
      hold.turnOn();
      expect(store.state).toEqual({});

      purifier.settle(MANUAL);
      await quiet();
      expect(store.state).toEqual({ held: MANUAL });
      expect(purifier.wants).toEqual([]);
    });

    it('should wait for the first report when the purifier cannot be reached', async () => {
      purifier.state = undefined;
      hold.turnOn();
      expect(store.state).toEqual({});

      purifier.state = { ...MANUAL };
      hold.reported();
      await quiet();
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

    it('should keep new settings when turned on again', () => {
      hold.turnOn();
      hold.turnOff();
      purifier.state = { ...MANUAL };
      hold.turnOn();

      expect(store.state).toEqual({ held: MANUAL });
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

    it('should carry on after a restart', async () => {
      create({ held: MANUAL });
      expect(hold.isOn()).toBe(true);

      purifier.report();
      await quiet();
      expect(purifier.wants).toEqual([{ mode: Mode.Manual, airflow: Airflow.High }]);
    });

    it('should keep the first report after a restart that had nothing kept yet', async () => {
      create({});
      expect(hold.isOn()).toBe(true);

      purifier.report();
      await quiet();
      expect(store.state).toEqual({ held: AUTO });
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

    it('should not start the quiet time over for a report that changes no setting', async () => {
      purifier.report({ plasmawave: Plasmawave.Off });
      await vi.advanceTimersByTimeAsync(1500);
      purifier.report();
      await vi.advanceTimersByTimeAsync(500);

      expect(purifier.wants).toEqual([{ plasmawave: Plasmawave.On }]);
    });

    it('should not be held off by a stream of sensor reports', async () => {
      purifier.report({ plasmawave: Plasmawave.Off });
      for (let reading = 0; reading < 10; reading++) {
        await vi.advanceTimersByTimeAsync(500);
        purifier.report({ airQuality: String(reading) } as never);
      }

      expect(purifier.wants).toEqual([{ plasmawave: Plasmawave.On }]);
    });

    it('should leave the fan speed to the purifier in auto', async () => {
      purifier.report({ airflow: Airflow.Turbo });
      await quiet();
      purifier.report({ airflow: Airflow.Sleep });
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

    it('should put manual back when the purifier is switched to auto', async () => {
      hold.turnOff();
      purifier.state = { ...MANUAL };
      hold.turnOn();

      purifier.report({ mode: Mode.Auto, airflow: Airflow.Low });
      await quiet();
      expect(purifier.wants).toEqual([{ mode: Mode.Manual, airflow: Airflow.High }]);
    });

    it('should ask for everything when turned off, since an off purifier reports other settings', async () => {
      purifier.report({ power: Power.Off, plasmawave: Plasmawave.Off });
      await quiet();

      expect(purifier.wants).toEqual([{ power: Power.On, mode: Mode.Auto, plasmawave: Plasmawave.On }]);
    });

    it('should only turn the purifier back off when off is what it keeps', async () => {
      hold.turnOff();
      purifier.state = { ...OFF };
      hold.turnOn();

      purifier.report({ power: Power.On, plasmawave: Plasmawave.On, mode: Mode.Manual });
      await quiet();
      expect(purifier.wants).toEqual([{ power: Power.Off }]);
    });

    it('should not act while the purifier cannot be reached, and put the change back once it can', async () => {
      purifier.report({ plasmawave: Plasmawave.Off });
      const unreachable = purifier.state;
      purifier.state = undefined;
      await quiet();
      expect(purifier.wants).toEqual([]);
      expect(store.state).toEqual({ held: AUTO });

      purifier.state = unreachable;
      hold.reported();
      await quiet();
      expect(purifier.wants).toEqual([{ plasmawave: Plasmawave.On }]);
    });

    it('should put back a second change after the first', async () => {
      purifier.report({ plasmawave: Plasmawave.Off });
      await quiet();
      purifier.settle();

      purifier.report({ power: Power.Off });
      await quiet();
      expect(purifier.wants).toHaveLength(2);
      expect(store.state).toEqual({ held: AUTO });
    });

    it('should not start another restore from reports that arrive during one', async () => {
      purifier.report({ power: Power.Off, plasmawave: Plasmawave.Off });
      await quiet();
      purifier.report({ power: Power.On });
      await quiet();

      expect(purifier.wants).toHaveLength(1);
    });

    it('should put back a press made during a restore next', async () => {
      purifier.report({ plasmawave: Plasmawave.Off });
      await quiet();
      purifier.report({ mode: Mode.Manual });
      purifier.settle();
      await quiet();

      expect(purifier.wants).toEqual([{ plasmawave: Plasmawave.On }, { mode: Mode.Auto }]);
      expect(store.state).toEqual({ held: AUTO });
    });
  });

  describe('a change asked for through the plugin', () => {
    beforeEach(() => hold.turnOn());

    it('should become what is kept at once', () => {
      purifier.ask({ mode: Mode.Manual, airflow: Airflow.High });

      expect(store.state).toEqual({ held: MANUAL });
    });

    it('should not be put back', async () => {
      purifier.ask({ mode: Mode.Manual, airflow: Airflow.High });
      purifier.report({ mode: Mode.Manual });
      purifier.settle({ mode: Mode.Manual, airflow: Airflow.High });
      await quiet();

      expect(store.state).toEqual({ held: MANUAL });
      expect(purifier.wants).toEqual([]);
    });

    it('should keep what the command changed on its own', async () => {
      purifier.ask({ power: Power.Off });
      purifier.settle({ power: Power.Off, plasmawave: Plasmawave.Off });
      await quiet();

      expect(store.state).toEqual({ held: OFF });
      expect(purifier.wants).toEqual([]);
    });

    it('should keep PlasmaWave as it was when asked to sleep', async () => {
      purifier.ask({ mode: Mode.Manual, airflow: Airflow.Sleep });
      purifier.settle({ mode: Mode.Manual, airflow: Airflow.Sleep, plasmawave: Plasmawave.Off });
      await quiet();

      expect(store.state).toEqual({ held: { ...AUTO, mode: Mode.Manual, airflow: Airflow.Sleep } });
      expect(purifier.wants).toEqual([]);
    });

    it('should keep what the command changed on its own when that is reported after it finished', async () => {
      hold.turnOff();
      purifier.state = { ...OFF };
      hold.turnOn();

      purifier.ask({ power: Power.On });
      purifier.settle({ power: Power.On });
      await vi.advanceTimersByTimeAsync(1000);
      purifier.report({ plasmawave: Plasmawave.On });
      await quiet();

      expect(store.state).toEqual({ held: AUTO });
      expect(purifier.wants).toEqual([]);
    });

    it('should still put back a press when the command was for a setting it does not hold', async () => {
      purifier.report({ mode: Mode.Manual, airflow: Airflow.Turbo });
      purifier.ask({ brightness: '30' } as never);
      purifier.settle({});
      await quiet();

      expect(purifier.wants).toEqual([{ mode: Mode.Auto }]);
      expect(store.state).toEqual({ held: AUTO });
    });

    it('should read the other settings again once the command is done', async () => {
      purifier.report({ plasmawave: Plasmawave.Off });
      purifier.ask({ mode: Mode.Manual, airflow: Airflow.High });
      await quiet();
      purifier.settle({ mode: Mode.Manual, airflow: Airflow.High });
      await quiet();

      expect(purifier.wants).toEqual([]);
      expect(store.state).toEqual({ held: { ...MANUAL, plasmawave: Plasmawave.Off } });
    });

    it('should be sent again when the purifier went offline before it landed', async () => {
      purifier.ask({ mode: Mode.Manual, airflow: Airflow.High });
      const before = purifier.state;
      purifier.state = undefined;
      purifier.settle({});
      await quiet();
      expect(store.state).toEqual({ held: MANUAL });

      purifier.state = before;
      hold.reported();
      await quiet();
      expect(store.state).toEqual({ held: MANUAL });
      expect(purifier.wants).toEqual([{ mode: Mode.Manual, airflow: Airflow.High }]);
    });

    it('should be kept when asked during a restore', async () => {
      purifier.report({ plasmawave: Plasmawave.Off });
      await quiet();
      purifier.ask({ mode: Mode.Manual, airflow: Airflow.High });
      purifier.settle({ mode: Mode.Manual, airflow: Airflow.High, plasmawave: Plasmawave.On });
      await quiet();

      expect(store.state).toEqual({ held: MANUAL });
      expect(purifier.wants).toHaveLength(1);
      expect(warnings()).toEqual([]);
    });

    it('should be ignored while the hold is off', async () => {
      hold.turnOff();
      purifier.ask({ mode: Mode.Manual });
      purifier.settle({ mode: Mode.Manual });
      await quiet();

      expect(store.state).toBeUndefined();
    });
  });

  describe('a purifier at sleep speed', () => {
    const ASLEEP = { airflow: Airflow.Sleep, plasmawave: Plasmawave.Off };
    const AWAKE = { airflow: Airflow.Low, plasmawave: Plasmawave.On };

    it('should be left alone when auto drops to it in the dark', async () => {
      hold.turnOn();
      purifier.report(ASLEEP);
      await quiet();

      expect(purifier.wants).toEqual([]);
      expect(store.state).toEqual({ held: AUTO });
    });

    it('should be left alone when it wakes up', async () => {
      hold.turnOn();
      purifier.report(ASLEEP);
      await quiet();
      purifier.report(AWAKE);
      await quiet();

      expect(purifier.wants).toEqual([]);
    });

    it('should get PlasmaWave put back if it is still off once awake', async () => {
      hold.turnOn();
      purifier.report(ASLEEP);
      await quiet();
      purifier.report({ airflow: Airflow.Low });
      await quiet();

      expect(purifier.wants).toEqual([{ plasmawave: Plasmawave.On }]);
    });

    it('should get a mode press put back', async () => {
      hold.turnOn();
      purifier.report(ASLEEP);
      await quiet();
      purifier.report({ mode: Mode.Manual });
      await quiet();

      expect(purifier.wants).toEqual([{ mode: Mode.Auto }]);
    });

    it('should take PlasmaWave once awake when the hold was turned on while asleep', async () => {
      const asleep = { power: Power.On, mode: Mode.Auto, airflow: Airflow.Sleep };
      purifier.state = { ...asleep, plasmawave: Plasmawave.Off };
      hold.turnOn();
      expect(store.state).toEqual({ held: asleep });

      purifier.report(AWAKE);
      await quiet();
      expect(store.state).toEqual({ held: { ...asleep, plasmawave: Plasmawave.On } });
      expect(purifier.wants).toEqual([]);

      purifier.report({ plasmawave: Plasmawave.Off });
      await quiet();
      expect(purifier.wants).toEqual([{ plasmawave: Plasmawave.On }]);
    });
  });

  describe('a restore that does not land', () => {
    beforeEach(() => hold.turnOn());

    it('should be tried again', async () => {
      purifier.report({ plasmawave: Plasmawave.Off });
      await quiet();
      purifier.settle({});
      await quiet();
      purifier.settle();

      expect(purifier.wants).toEqual([{ plasmawave: Plasmawave.On }, { plasmawave: Plasmawave.On }]);
      expect(store.state).toEqual({ held: AUTO });
      expect(warnings()).toEqual([]);
    });

    it('should keep being tried while commands fail or buttons are pressed again', async () => {
      purifier.report({ power: Power.Off });
      for (let attempt = 0; attempt < SETTINGS.maxRestores; attempt++) {
        await quiet();
        purifier.settle({});
      }

      expect(purifier.wants).toHaveLength(SETTINGS.maxRestores);
      expect(store.state).toEqual({ held: AUTO });
      expect(warnings()).toEqual([]);
    });

    it('should keep what the purifier reports once it has refused a setting twice', async () => {
      purifier.report({ plasmawave: Plasmawave.Off });
      await quiet();
      purifier.settle({}, ['plasmawave']);
      expect(warnings()).toEqual([]);

      await quiet();
      expect(purifier.wants).toHaveLength(2);
      purifier.settle({}, ['plasmawave']);

      expect(warnings()).toEqual(['virtual child lock could not put back plasmawave, keeping what the purifier reports']);
      expect(store.state).toEqual({ held: { ...AUTO, plasmawave: Plasmawave.Off } });
      await quiet();
      expect(purifier.wants).toHaveLength(2);
    });

    it('should keep holding the settings the purifier did take', async () => {
      purifier.report({ mode: Mode.Manual, plasmawave: Plasmawave.Off });
      await quiet();
      purifier.settle({ mode: Mode.Auto }, ['plasmawave']);
      await quiet();
      purifier.settle({}, ['plasmawave']);

      expect(store.state).toEqual({ held: { ...AUTO, plasmawave: Plasmawave.Off } });

      purifier.report({ mode: Mode.Manual });
      await quiet();
      expect(purifier.wants.at(-1)).toEqual({ mode: Mode.Auto });
    });

    it('should start counting again after a restore the purifier took', async () => {
      for (let round = 0; round < 3; round++) {
        purifier.report({ plasmawave: Plasmawave.Off });
        await quiet();
        purifier.settle({}, ['plasmawave']);
        await quiet();
        purifier.settle();
        await vi.advanceTimersByTimeAsync(SETTINGS.windowMs);
      }

      expect(store.state).toEqual({ held: AUTO });
      expect(warnings()).toEqual([]);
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
      await pressAndRestore();
      expect(purifier.wants).toHaveLength(SETTINGS.maxRestores);
      expect(warnings()).toEqual(['virtual child lock put settings back 3 times in a row, resting']);
      expect(store.state).toEqual({ held: AUTO });

      await vi.advanceTimersByTimeAsync(SETTINGS.windowMs);
      expect(purifier.wants).toHaveLength(SETTINGS.maxRestores + 1);
    });

    it('should never rest when the restores are spread over time', async () => {
      for (let press = 0; press < SETTINGS.maxRestores * 3; press++) {
        await pressAndRestore();
        await vi.advanceTimersByTimeAsync(SETTINGS.windowMs / 2);
      }

      expect(purifier.wants).toHaveLength(SETTINGS.maxRestores * 3);
      expect(warnings()).toEqual([]);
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
});

describe('NO_HOLD', () => {
  it('should stay off', () => {
    NO_HOLD.turnOn();
    NO_HOLD.asked({ power: Power.Off });
    NO_HOLD.reported();
    NO_HOLD.settled([]);

    expect(NO_HOLD.isOn()).toBe(false);
  });
});

describe('drift', () => {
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
    ['auto at sleep speed', AUTO, { ...AUTO, airflow: Airflow.Sleep, plasmawave: Plasmawave.Off }, {}],
    [
      'sleep pressed in auto',
      AUTO,
      { ...AUTO, mode: Mode.Manual, airflow: Airflow.Sleep, plasmawave: Plasmawave.Off },
      { mode: Mode.Auto },
    ],
    ['a purifier without plasmawave', { power: Power.On, mode: Mode.Auto }, { ...AUTO, plasmawave: Plasmawave.Off }, {}],
    [
      'turned off while kept in sleep',
      { ...MANUAL, airflow: Airflow.Sleep },
      OFF,
      { power: Power.On, mode: Mode.Manual, airflow: Airflow.Sleep },
    ],
    [
      'speed pressed while kept in sleep',
      { ...MANUAL, airflow: Airflow.Sleep },
      { ...MANUAL, airflow: Airflow.Low, plasmawave: Plasmawave.Off },
      { airflow: Airflow.Sleep },
    ],
    ['nothing kept', {}, AUTO, {}],
  ])('%s', (_, held, current, expected) => {
    expect(drift(held, current)).toEqual(expected);
  });
});
