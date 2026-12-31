import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChildLock, Power } from 'winix-api';
import { Controls } from '../../src/control/control-loop';
import {
  LockedPurifier, NO_PERSISTENT_LOCK, PersistentChildLock, PersistentLockState, PersistentLockStore,
} from '../../src/control/persistent-child-lock';

type Settings = Partial<Controls>;

const RUNNING_LOCKED: Settings = { power: Power.On, childLock: ChildLock.On };
const RUNNING_UNLOCKED: Settings = { power: Power.On, childLock: ChildLock.Off };
const OFF_UNLOCKED: Settings = { power: Power.Off, childLock: ChildLock.Off };
const OFF_LOCKED: Settings = { power: Power.Off, childLock: ChildLock.On };

class FakePurifier implements LockedPurifier {
  state: Settings | undefined;
  sending = false;
  locks = 0;

  current(): Settings | undefined {
    return this.state;
  }

  busy(): boolean {
    return this.sending;
  }

  lock(): void {
    this.locks++;
  }
}

class MemoryStore implements PersistentLockStore {
  constructor(public state?: PersistentLockState) {
  }

  load(): PersistentLockState | undefined {
    return this.state;
  }

  save(state: PersistentLockState | undefined): void {
    this.state = state;
  }
}

describe('PersistentChildLock', () => {
  let purifier: FakePurifier;
  let store: MemoryStore;
  let lock: PersistentChildLock;
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

  const create = () => {
    lock = new PersistentChildLock(purifier, store, log as never);
  };
  const report = (settings: Settings | undefined) => {
    purifier.state = settings;
    lock.reported();
  };
  const startAt = (settings: Settings) => {
    create();
    report(settings);
  };

  beforeEach(() => {
    purifier = new FakePurifier();
    store = new MemoryStore();
  });

  it('should lock again when the lock drops with the power', () => {
    startAt(RUNNING_LOCKED);

    report(OFF_UNLOCKED);

    expect(purifier.locks).toBe(1);
  });

  it('should ask once while the purifier stays off', () => {
    startAt(RUNNING_LOCKED);

    report(OFF_UNLOCKED);
    report(OFF_UNLOCKED);
    report(OFF_UNLOCKED);

    expect(purifier.locks).toBe(1);
  });

  it('should ask again at power on when the lock did not take while off', () => {
    startAt(RUNNING_LOCKED);
    report(OFF_UNLOCKED);

    report(RUNNING_UNLOCKED);
    report(RUNNING_UNLOCKED);

    expect(purifier.locks).toBe(2);
  });

  it('should leave a lock that took while off alone at power on', () => {
    startAt(RUNNING_LOCKED);
    report(OFF_UNLOCKED);

    report(OFF_LOCKED);
    report(RUNNING_LOCKED);

    expect(purifier.locks).toBe(1);
  });

  it('should lock again on every power off', () => {
    startAt(RUNNING_LOCKED);

    for (let i = 0; i < 3; i++) {
      report(OFF_UNLOCKED);
      report(OFF_LOCKED);
      report(RUNNING_LOCKED);
    }

    expect(purifier.locks).toBe(3);
  });

  it('should keep an unlock made on the running purifier', () => {
    startAt(RUNNING_LOCKED);

    report(RUNNING_UNLOCKED);
    report(OFF_UNLOCKED);
    report(RUNNING_UNLOCKED);

    expect(purifier.locks).toBe(0);
  });

  it('should keep an unlock made while the purifier is off', () => {
    startAt(OFF_LOCKED);

    report(OFF_UNLOCKED);
    report(RUNNING_UNLOCKED);

    expect(purifier.locks).toBe(0);
  });

  it('should keep a lock that was turned on and straight back off while the purifier is off', () => {
    startAt(OFF_UNLOCKED);

    lock.asked({ childLock: ChildLock.On });
    report(OFF_LOCKED);
    lock.asked({ childLock: ChildLock.Off });
    report(OFF_UNLOCKED);
    report(RUNNING_UNLOCKED);

    expect(purifier.locks).toBe(0);
  });

  it('should keep an unlock that was asked for', () => {
    startAt(RUNNING_LOCKED);

    lock.asked({ childLock: ChildLock.Off });
    report(RUNNING_UNLOCKED);
    report(OFF_UNLOCKED);

    expect(purifier.locks).toBe(0);
  });

  it('should keep a lock asked for while off from then on', () => {
    startAt(OFF_UNLOCKED);

    lock.asked({ childLock: ChildLock.On });
    report(OFF_LOCKED);
    report(RUNNING_LOCKED);
    report(OFF_UNLOCKED);

    expect(purifier.locks).toBe(1);
  });

  it('should change nothing when other settings are asked for', () => {
    startAt(RUNNING_LOCKED);

    lock.asked({ power: Power.Off });
    report(OFF_UNLOCKED);

    expect(purifier.locks).toBe(1);
  });

  it('should keep a lock put on at the purifier too', () => {
    startAt(RUNNING_UNLOCKED);

    report(RUNNING_LOCKED);
    report(OFF_UNLOCKED);

    expect(purifier.locks).toBe(1);
  });

  it('should leave a purifier that was never locked unlocked', () => {
    startAt(RUNNING_UNLOCKED);

    report(OFF_UNLOCKED);
    report(RUNNING_UNLOCKED);

    expect(purifier.locks).toBe(0);
  });

  it('should never ask a purifier that keeps its lock through power off', () => {
    startAt(RUNNING_LOCKED);

    report(OFF_LOCKED);
    report(RUNNING_LOCKED);

    expect(purifier.locks).toBe(0);
  });

  it('should wait for commands on their way', () => {
    startAt(RUNNING_LOCKED);
    purifier.sending = true;

    report(OFF_UNLOCKED);
    expect(purifier.locks).toBe(0);

    purifier.sending = false;
    lock.settled(false);
    expect(purifier.locks).toBe(1);
  });

  it('should ask again at the next report when the lock command could not be sent', () => {
    startAt(RUNNING_LOCKED);
    report(OFF_UNLOCKED);

    lock.settled(true);
    expect(purifier.locks).toBe(1);

    report(OFF_UNLOCKED);
    expect(purifier.locks).toBe(2);
  });

  it('should lock again when it was turned off and on between two reports', () => {
    startAt(RUNNING_LOCKED);

    lock.asked({ power: Power.Off });
    lock.asked({ power: Power.On });
    report(RUNNING_UNLOCKED);

    expect(purifier.locks).toBe(1);
    expect(store.state).toEqual({ locked: true });
  });

  it('should keep an unlock made on the purifier after it was asked for the power it already has', () => {
    startAt(RUNNING_LOCKED);

    lock.asked({ power: Power.On });
    report(RUNNING_UNLOCKED);

    expect(purifier.locks).toBe(0);
    expect(store.state).toEqual({ locked: false });
  });

  it('should lock again when the purifier comes back unlocked', () => {
    startAt(RUNNING_LOCKED);

    report(undefined);
    report(RUNNING_UNLOCKED);

    expect(purifier.locks).toBe(1);
  });

  it('should do nothing while the purifier cannot be reached', () => {
    startAt(RUNNING_LOCKED);

    report(undefined);
    lock.settled(false);

    expect(purifier.locks).toBe(0);
  });

  it('should remember across a restart that the purifier was locked', () => {
    startAt(RUNNING_LOCKED);
    expect(store.state).toEqual({ locked: true });

    create();
    report(OFF_UNLOCKED);

    expect(purifier.locks).toBe(1);
  });

  it('should do nothing without one', () => {
    purifier.state = OFF_UNLOCKED;

    NO_PERSISTENT_LOCK.asked({ childLock: ChildLock.On });
    NO_PERSISTENT_LOCK.reported();
    NO_PERSISTENT_LOCK.settled(false);

    expect(purifier.locks).toBe(0);
  });
});
