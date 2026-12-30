import { ChildLock, Power } from 'winix-api';
import { DeviceLogger } from '../logger';
import { Controls } from './control-loop';

export interface PersistentLock {
  /** Call when anything but this asks the purifier to change. */
  asked(changes: Partial<Controls>): void;
  /** Call for every report, after applying it, and when the purifier can't be reached. */
  reported(): void;
  /** Call when everything asked of the purifier has been sent or given up on. */
  settled(): void;
}

export interface LockedPurifier {
  /** The settings the purifier last reported, or nothing while they are not known or it can't be reached. */
  current(): Partial<Controls> | undefined;
  /** Commands are waiting to go out or on their way. */
  busy(): boolean;
  lock(): void;
}

export interface PersistentLockState {
  locked: boolean;
}

export interface PersistentLockStore {
  load(): PersistentLockState | undefined;
  save(state: PersistentLockState | undefined): void;
}

/** For a purifier whose child lock is left as the purifier has it. */
export const NO_PERSISTENT_LOCK: PersistentLock = {
  asked: () => undefined,
  reported: () => undefined,
  settled: () => undefined,
};

/** Puts a purifier's child lock back when the purifier drops it by powering off. */
export class PersistentChildLock implements PersistentLock {

  private state: PersistentLockState | undefined;
  /** Running and locked at the last report. An unlock only counts as meant from there. */
  private wasRunningLocked = false;
  /** The power state the lock was last put back in, so a purifier that won't take it is asked once per power change. */
  private tried: Power | undefined;

  constructor(
    private readonly purifier: LockedPurifier,
    private readonly store: PersistentLockStore,
    private readonly log: DeviceLogger,
  ) {
    this.state = store.load();
  }

  asked(changes: Partial<Controls>): void {
    if (changes.childLock === undefined) {
      return;
    }
    this.tried = undefined;
    this.remember(changes.childLock === ChildLock.On);
  }

  reported(): void {
    const current = this.purifier.current();
    const wasRunningLocked = this.wasRunningLocked;
    const running = current?.power === Power.On;
    const locked = current?.childLock === ChildLock.On;
    this.wasRunningLocked = running && locked;
    if (!current) {
      return;
    }

    if (locked) {
      this.tried = undefined;
      this.remember(true);
      return;
    }
    if (!this.state || (running && wasRunningLocked)) {
      this.remember(false);
      return;
    }
    this.putBack();
  }

  settled(): void {
    this.putBack();
  }

  private putBack(): void {
    const current = this.purifier.current();
    if (!this.state?.locked || !current || this.purifier.busy() || current.childLock === ChildLock.On) {
      return;
    }
    if (this.tried === current.power) {
      return;
    }
    this.tried = current.power;
    this.log.info('persistent child lock is putting the child lock back');
    this.purifier.lock();
  }

  private remember(locked: boolean): void {
    if (this.state?.locked === locked) {
      return;
    }
    this.state = { locked };
    this.store.save(this.state);
  }
}
