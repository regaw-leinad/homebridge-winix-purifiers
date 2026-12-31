import { DeviceStatus, RateLimitError, UpstreamUnavailableError } from 'winix-api';
import { DeviceLogger } from '../logger';

export type Controls = Pick<
  DeviceStatus, 'power' | 'mode' | 'airflow' | 'plasmawave' | 'childLock' | 'pollutionLamp' | 'uv' | 'brightness'
>;
export type Control = keyof Controls;

// Power first: a purifier that is off ignores everything else.
const ORDER: Control[] = ['power', 'mode', 'airflow', 'plasmawave', 'childLock', 'pollutionLamp', 'uv', 'brightness'];

export interface Purifier {
  reported(): Partial<Controls>;
  send(control: Control, value: Controls[Control]): Promise<void>;
  /** Nothing could confirm the command, so take it as applied. */
  assume(control: Control, value: Controls[Control]): void;
}

export interface ControlListener {
  /** What should be shown changed without a report from the purifier. */
  changed(): void;
  /** Commands went out. Ask the purifier for a fresh reading. */
  check(): void;
  /** Everything asked for has been sent or given up on. Refused are the controls the purifier kept its own value for. */
  settled(refused: Control[], failed: boolean): void;
}

export interface ControlSettings {
  /** Lets the writes of one scene or slider drag arrive before the first command goes out. */
  startDelayMs: number;
  /** How long to wait for the purifier's report before sending the next command anyway. */
  reportTimeoutMs: number;
  /** How long to wait for the fresh reading that checks commands no report confirmed. */
  checkTimeoutMs: number;
  maxAttempts: number;
}

export const DEFAULT_CONTROL_SETTINGS: ControlSettings = {
  startDelayMs: 250,
  reportTimeoutMs: 3000,
  checkTimeoutMs: 6000,
  maxAttempts: 3,
};

interface Wait {
  controls: Control[];
  answers: () => boolean;
  reported: () => void;
}

/** Holds what was asked of a purifier and sends one command at a time until its reports match. */
export class ControlLoop {

  private target: Partial<Controls> = {};
  private readonly attempts = new Map<Control, number>();
  private readonly unconfirmed = new Map<Control, Controls[Control]>();
  private startTimer: NodeJS.Timeout | undefined;
  private running = false;
  private stopped = false;
  private refused: Control[] = [];
  private failed = false;
  private wait: Wait | null = null;

  constructor(
    private readonly purifier: Purifier,
    private readonly listener: ControlListener,
    private readonly log: DeviceLogger,
    private readonly settings: ControlSettings = DEFAULT_CONTROL_SETTINGS,
  ) {
  }

  want(changes: Partial<Controls>, drop: Control[] = []): void {
    drop.forEach(control => delete this.target[control]);
    Object.assign(this.target, changes);
    (Object.keys(changes) as Control[]).forEach(control => this.attempts.delete(control));
    this.listener.changed();

    if (this.running) {
      return;
    }
    clearTimeout(this.startTimer);
    this.startTimer = setTimeout(() => this.run(), this.settings.startDelayMs);
  }

  busy(): boolean {
    return this.running || this.startTimer !== undefined;
  }

  wanted(): Partial<Controls> {
    return { ...this.target };
  }

  /** Call for every report, after applying it, with the names of the values it carried. */
  reported(names: string[]): void {
    if (this.wait?.controls.some(control => names.includes(control)) && this.wait.answers()) {
      this.wait.reported();
    }
  }

  stop(): void {
    clearTimeout(this.startTimer);
    this.startTimer = undefined;
    this.target = {};
    this.stopped = true;
  }

  private async run(): Promise<void> {
    this.startTimer = undefined;
    this.running = true;

    while (await this.sendAll()) {
      this.listener.check();
      if (this.unconfirmed.size === 0) {
        break;
      }
      const reading = this.listen([...this.unconfirmed.keys()], () => true);
      if (!await this.arrives(reading, this.settings.checkTimeoutMs)) {
        this.assumeUnconfirmed();
      }
      this.unconfirmed.clear();
    }

    this.target = {};
    this.attempts.clear();
    this.unconfirmed.clear();
    this.running = false;
    const refused = this.refused;
    const failed = this.failed;
    this.refused = [];
    this.failed = false;
    if (!this.stopped) {
      this.listener.settled(refused, failed);
    }
  }

  private async sendAll(): Promise<boolean> {
    let sent = false;
    for (let control = this.next(); control; control = this.next()) {
      sent = await this.step(control) || sent;
    }
    return sent;
  }

  private next(): Control | undefined {
    const reported = this.purifier.reported();
    return ORDER.find(control => control in this.target
      && this.target[control] !== reported[control]
      && this.target[control] !== this.unconfirmed.get(control));
  }

  private async step(control: Control): Promise<boolean> {
    const value = this.target[control];
    const attempt = (this.attempts.get(control) ?? 0) + 1;

    if (attempt > this.settings.maxAttempts) {
      this.log.warn(`purifier did not change ${control} to ${value} after ${this.settings.maxAttempts} tries, giving up`);
      delete this.target[control];
      this.refused.push(control);
      this.listener.changed();
      return false;
    }
    this.attempts.set(control, attempt);

    try {
      this.log.debug('control:send', control, value, `(try ${attempt})`);
      // A purifier silently drops a command that follows another too closely. Its report says it is ready.
      // A report of another value may predate the command, so only the fresh reading decides that it was dropped.
      const report = this.listen([control], () => this.purifier.reported()[control] === value);
      await this.purifier.send(control, value);
      if (!await this.arrives(report, this.settings.reportTimeoutMs)) {
        this.unconfirmed.set(control, value);
      }
    } catch (e) {
      this.wait = null;
      this.logFailure(control, e);
      this.failed = true;
      this.target = {};
      this.assumeUnconfirmed();
      this.listener.changed();
    }
    return true;
  }

  private assumeUnconfirmed(): void {
    this.unconfirmed.forEach((value, control) => this.purifier.assume(control, value));
    this.unconfirmed.clear();
  }

  /** Resolves when a report carrying one of the controls arrives and answers the question. */
  private listen(controls: Control[], answers: () => boolean): Promise<true> {
    return new Promise(resolve => {
      this.wait = { controls, answers, reported: () => resolve(true) };
    });
  }

  private async arrives(report: Promise<true>, timeoutMs: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<false>(resolve => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    const arrived = await Promise.race([report, timeout]);
    clearTimeout(timer);
    this.wait = null;
    return arrived;
  }

  private logFailure(control: Control, e: unknown): void {
    const message = e instanceof Error ? e.message : String(e);
    if (e instanceof RateLimitError || e instanceof UpstreamUnavailableError) {
      this.log.warn(`error setting ${control}: Winix API transient: ${e.constructor.name}: ${message}`);
      return;
    }
    this.log.error(`error setting ${control}:`, message);
  }
}
