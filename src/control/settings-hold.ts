import { Airflow, Mode, Power } from 'winix-api';
import { DeviceLogger } from '../logger';
import { Controls } from './control-loop';

const HELD = ['power', 'mode', 'airflow', 'plasmawave'] as const;
type HeldControl = typeof HELD[number];

export type HeldSettings = Partial<Pick<Controls, HeldControl>>;

export interface Hold {
  isOn(): boolean;
  turnOn(): void;
  turnOff(): void;
  stop(): void;
  /** Call when anything but the hold asks the purifier to change. */
  asked(changes: Partial<Controls>): void;
  /** Call for every report, after applying it. */
  reported(): void;
  /** Call when everything asked of the purifier has been sent or given up on, with the controls it would not take. */
  settled(refused: string[]): void;
}

export interface HeldPurifier {
  /** The settings the purifier last reported, or nothing while they are not known or it can't be reached. */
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
  /** Restores in a row the purifier refuses for a setting before its own value is kept instead. */
  maxRefusals: number;
  /** More restores than this within the window and the hold rests until the window has passed. */
  maxRestores: number;
  windowMs: number;
}

export const DEFAULT_HOLD_SETTINGS: HoldSettings = {
  quietMs: 2000,
  maxRefusals: 2,
  maxRestores: 10,
  windowMs: 5 * 60 * 1000,
};

/** For a purifier that has no hold. */
export const NO_HOLD: Hold = {
  isOn: () => false,
  turnOn: () => undefined,
  turnOff: () => undefined,
  stop: () => undefined,
  asked: () => undefined,
  reported: () => undefined,
  settled: () => undefined,
};

/** Keeps a purifier at the settings it had when the hold was turned on, putting back what its buttons change. */
export class SettingsHold implements Hold {

  private state: HoldState | undefined;
  private timer: NodeJS.Timeout | undefined;
  /** The settings the running timer was started at, so a report that changes none of them does not restart it. */
  private pending: string | undefined;
  /** Asked for since the settings were last read. These are kept over what the purifier reports. */
  private asks: HeldSettings = {};
  /** The settings have to be read again: they were just asked for, or never read. */
  private reading = false;
  private restoring: HeldSettings | undefined;
  private readonly refusals = new Map<string, number>();
  private restores: number[] = [];
  private resting = false;

  constructor(
    private readonly purifier: HeldPurifier,
    private readonly store: HoldStore,
    private readonly log: DeviceLogger,
    private readonly settings: HoldSettings = DEFAULT_HOLD_SETTINGS,
  ) {
    this.state = store.load();
    this.reading = this.state !== undefined && !this.state.held;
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
    this.reading = true;
    // Settings asked for together with the hold are part of what it should keep.
    if (!this.purifier.busy()) {
      this.read();
    }
  }

  turnOff(): void {
    this.stop();
    this.state = undefined;
    this.asks = {};
    this.reading = false;
    this.restoring = undefined;
    this.refusals.clear();
    this.restores = [];
    this.resting = false;
    this.store.save(undefined);
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.pending = undefined;
  }

  asked(changes: Partial<Controls>): void {
    const asked = pick(changes);
    if (!this.state || isEmpty(asked)) {
      return;
    }
    this.stop();
    Object.assign(this.asks, asked);
    // What a command changes on its own shows in the reports that follow it.
    this.reading = true;
    if (this.state.held) {
      this.state = { held: { ...this.state.held, ...asked } };
      this.store.save(this.state);
    }
  }

  reported(): void {
    if (!this.state || this.purifier.busy()) {
      return;
    }
    this.wait();
  }

  settled(refused: string[]): void {
    if (!this.state) {
      return;
    }
    if (this.restoring) {
      this.count(this.restoring, refused);
      this.restoring = undefined;
    }
    this.wait();
  }

  /** Starts the quiet time if there is something to do once the purifier has been still. */
  private wait(): void {
    const current = this.purifier.current();
    if (!current || !(this.reading || this.hasDrift() || !isEmpty(this.missing(current)))) {
      this.stop();
      return;
    }
    const pending = JSON.stringify(pick(current));
    if (this.timer && pending === this.pending) {
      return;
    }
    this.stop();
    this.pending = pending;
    this.timer = setTimeout(() => this.act(), this.settings.quietMs);
  }

  private act(): void {
    this.stop();
    if (this.purifier.busy() || (this.reading && !this.read())) {
      return;
    }
    this.complete();
    this.restore();
  }

  private read(): boolean {
    const current = this.purifier.current();
    if (!this.state || !current) {
      return false;
    }
    const held = this.state.held ?? {};
    const kept = Object.fromEntries(Object.entries(held).filter(([control]) => decides(current).includes(control)));
    this.state = { held: { ...kept, ...own(current), ...this.asks } };
    this.asks = {};
    this.reading = false;
    this.refusals.clear();
    this.store.save(this.state);
    this.log.debug('hold:read', JSON.stringify(this.state.held));
    return true;
  }

  private missing(current: HeldSettings): HeldSettings {
    const held = this.state?.held;
    if (!held) {
      return {};
    }
    return Object.fromEntries(Object.entries(own(current)).filter(([control]) => !(control in held)));
  }

  /** Takes what the purifier was deciding for itself when the settings were read. */
  private complete(): void {
    const current = this.purifier.current();
    const missing = current ? this.missing(current) : {};
    if (isEmpty(missing) || !this.state?.held) {
      return;
    }
    this.state = { held: { ...this.state.held, ...missing } };
    this.store.save(this.state);
  }

  private restore(): void {
    const changes = this.drift();
    if (isEmpty(changes) || this.rests()) {
      return;
    }
    this.restoring = changes;
    this.log.info('settings changed on the purifier, virtual child lock is putting back', describe(changes));
    this.purifier.want(changes);
  }

  /** Only a purifier seen keeping its own value counts. A failed command or another press is tried again. */
  private count(restored: HeldSettings, refused: string[]): void {
    const current = this.purifier.current();
    const kept: HeldSettings = {};
    for (const control of Object.keys(restored) as HeldControl[]) {
      const refusals = refused.includes(control) ? (this.refusals.get(control) ?? 0) + 1 : 0;
      if (refusals === 0 || !current) {
        this.refusals.delete(control);
      } else if (refusals < this.settings.maxRefusals) {
        this.refusals.set(control, refusals);
      } else {
        this.refusals.delete(control);
        Object.assign(kept, { [control]: current[control] });
      }
    }
    if (isEmpty(kept) || !this.state?.held) {
      return;
    }
    this.state = { held: { ...this.state.held, ...kept } };
    this.store.save(this.state);
    this.log.warn(`virtual child lock could not put back ${Object.keys(kept).join(', ')}, keeping what the purifier reports`);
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
    this.timer = setTimeout(() => this.act(), this.settings.windowMs - (now - this.restores[0]));
    return true;
  }

  private hasDrift(): boolean {
    return !isEmpty(this.drift());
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
  const leftToPurifier = held.mode === Mode.Manual ? decides(held) : ['airflow'];
  const wanted = Object.fromEntries(Object.entries(held).filter(([control]) => !leftToPurifier.includes(control)));
  if (current.power !== held.power) {
    // An off purifier reports its mode and PlasmaWave as something else. They are checked again once it is on.
    return wanted;
  }
  const own = decides(current);
  return Object.fromEntries(
    Object.entries(wanted).filter(([control, value]) => !own.includes(control) && current[control as HeldControl] !== value),
  );
}

/** What the purifier is deciding for itself right now. */
function decides(current: HeldSettings): string[] {
  // At sleep speed the purifier turns PlasmaWave off, and back on when it speeds up.
  return current.airflow === Airflow.Sleep ? ['plasmawave'] : [];
}

function own(current: HeldSettings): HeldSettings {
  const settings = pick(current);
  return Object.fromEntries(Object.entries(settings).filter(([control]) => !decides(current).includes(control)));
}

function pick(settings: Partial<Controls>): HeldSettings {
  return defined(Object.fromEntries(HELD.map(control => [control, settings[control]])));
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
