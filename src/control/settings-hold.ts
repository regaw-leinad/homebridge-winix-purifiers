import { Mode, Power } from 'winix-api';
import { DeviceLogger } from '../logger';
import { Controls } from './control-loop';

export type HeldSettings = Partial<Pick<Controls, 'power' | 'mode' | 'airflow' | 'plasmawave'>>;

export interface HeldPurifier {
  /** What the purifier last reported, or nothing while it can't be reached. */
  current(): HeldSettings | undefined;
  /** Commands are waiting to go out or on their way. */
  busy(): boolean;
  want(changes: HeldSettings): void;
}

export interface HoldState {
  held?: HeldSettings;
}

export interface HoldStore {
  load(): HoldState | undefined;
  save(state: HoldState | undefined): void;
}

export interface HoldSettings {
  /** How long the purifier's settings must stay still before they are put back, so a burst of presses is one restore. */
  quietMs: number;
  /** Restores in a row that leave something changed before the purifier's own value is held instead. */
  maxFailedRestores: number;
  /** More restores than this within the window and the hold rests until the window has passed. */
  maxRestores: number;
  windowMs: number;
}

export const DEFAULT_HOLD_SETTINGS: HoldSettings = {
  quietMs: 2000,
  maxFailedRestores: 2,
  maxRestores: 10,
  windowMs: 5 * 60 * 1000,
};

/** Keeps a purifier at the settings it had when the hold was turned on, putting back what its buttons change. */
export class SettingsHold {

  private state: HoldState | undefined;
  private timer: NodeJS.Timeout | undefined;
  private asking = false;
  private restoring = false;
  private failedRestores = 0;
  private restores: number[] = [];
  private resting = false;

  constructor(
    private readonly purifier: HeldPurifier,
    private readonly store: HoldStore,
    private readonly log: DeviceLogger,
    private readonly settings: HoldSettings = DEFAULT_HOLD_SETTINGS,
  ) {
    this.state = store.load();
  }

  isOn(): boolean {
    return this.state !== undefined;
  }

  turnOn(): void {
    if (this.state) {
      return;
    }
    this.state = {};
    this.store.save(this.state);
    // Settings asked for together with the hold are part of what it should keep.
    this.asking = this.purifier.busy();
    if (!this.asking) {
      this.capture();
    }
  }

  turnOff(): void {
    this.stop();
    this.state = undefined;
    this.asking = false;
    this.restoring = false;
    this.failedRestores = 0;
    this.restores = [];
    this.resting = false;
    this.store.save(undefined);
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** Call before anything but the hold asks the purifier to change. */
  asked(): void {
    if (!this.state) {
      return;
    }
    this.stop();
    this.asking = true;
  }

  /** Call for every report, after applying it. */
  reported(): void {
    if (!this.state || this.purifier.busy()) {
      return;
    }
    if (!this.state.held) {
      this.capture();
      return;
    }
    this.stop();
    if (isEmpty(this.drift())) {
      return;
    }
    this.timer = setTimeout(() => this.restore(), this.settings.quietMs);
  }

  /** Call when everything asked of the purifier has been sent or given up on. */
  settled(): void {
    if (!this.state) {
      return;
    }
    if (this.asking) {
      this.asking = false;
      this.restoring = false;
      this.failedRestores = 0;
      this.capture();
      return;
    }
    if (!this.restoring) {
      return;
    }
    this.restoring = false;

    const left = this.drift();
    if (isEmpty(left)) {
      this.failedRestores = 0;
      return;
    }
    this.failedRestores++;
    if (this.failedRestores < this.settings.maxFailedRestores) {
      this.timer = setTimeout(() => this.restore(), this.settings.quietMs);
      return;
    }
    this.failedRestores = 0;
    this.log.warn(`virtual child lock could not put back ${Object.keys(left).join(', ')}, keeping what the purifier reports`);
    this.capture();
  }

  private capture(): void {
    const current = this.purifier.current();
    if (!this.state || !current) {
      return;
    }
    const { power, mode, airflow, plasmawave } = current;
    this.state = { held: defined({ power, mode, airflow, plasmawave }) };
    this.store.save(this.state);
    this.log.debug('hold:capture', JSON.stringify(this.state.held));
  }

  private restore(): void {
    this.timer = undefined;
    const changes = this.drift();
    if (isEmpty(changes) || this.purifier.busy() || this.rests()) {
      return;
    }
    this.restoring = true;
    this.log.info('settings changed on the purifier, virtual child lock is putting back', describe(changes));
    this.purifier.want(changes);
  }

  private rests(): boolean {
    const now = Date.now();
    this.restores = this.restores.filter(at => now - at < this.settings.windowMs);
    if (this.restores.length < this.settings.maxRestores) {
      this.resting = false;
      this.restores.push(now);
      return false;
    }

    if (!this.resting) {
      this.resting = true;
      this.log.warn(`virtual child lock put settings back ${this.restores.length} times in a row, resting`);
    }
    this.timer = setTimeout(() => this.restore(), this.settings.windowMs - (now - this.restores[0]));
    return true;
  }

  private drift(): HeldSettings {
    const held = this.state?.held;
    const current = this.purifier.current();
    if (!held || !current) {
      return {};
    }
    return drift(held, current);
  }
}

/** What has to be asked of the purifier to get it back to the held settings. */
export function drift(held: HeldSettings, current: HeldSettings): HeldSettings {
  if (held.power === Power.Off) {
    return current.power === Power.Off ? {} : { power: Power.Off };
  }

  // The purifier picks its own speed in auto.
  const wanted = defined(held.mode === Mode.Manual ? held : { ...held, airflow: undefined });
  if (current.power !== held.power) {
    // An off purifier reports its mode and PlasmaWave as something else. They are checked again once it is on.
    return wanted;
  }
  return Object.fromEntries(
    Object.entries(wanted).filter(([control, value]) => current[control as keyof HeldSettings] !== value),
  );
}

function defined(settings: HeldSettings): HeldSettings {
  return Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== undefined));
}

function isEmpty(settings: HeldSettings): boolean {
  return Object.keys(settings).length === 0;
}

function describe(settings: HeldSettings): string {
  return Object.entries(settings).map(([control, value]) => `${control}=${value}`).join(' ');
}
