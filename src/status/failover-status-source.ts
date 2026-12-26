import { Logger } from 'homebridge';
import { DeviceLogger } from '../logger';
import { clearTimer } from './timers';
import { StatusListener, StatusSource } from './status-source';

export interface FailoverSettings {
  /** How long a source that was working may stay down before the next one takes over. */
  graceMs: number;
}

export const DEFAULT_FAILOVER_SETTINGS: FailoverSettings = {
  graceMs: 2 * 60 * 1000,
};

interface Entry {
  source: StatusSource;
  started: boolean;
  available: boolean;
  graceTimer: NodeJS.Timeout | null;
}

interface Watched {
  listener: StatusListener;
  log: DeviceLogger;
}

/** Runs the first source that is available, in the order given, and falls back down the list. */
export class FailoverStatusSource implements StatusSource {

  readonly name = 'failover';
  private readonly entries: Entry[];
  private readonly watched = new Map<string, Watched>();
  private onAvailable: (available: boolean) => void = () => undefined;
  private available?: boolean;
  private activeName?: string;

  /** onActive is given the name of the source now in use, or undefined while none is. */
  constructor(
    sources: StatusSource[],
    private readonly settings: FailoverSettings,
    private readonly log: Logger,
    private readonly onActive: (name: string | undefined) => void,
  ) {
    this.entries = sources.map(source => ({ source, started: false, available: false, graceTimer: null }));
  }

  async start(onAvailable: (available: boolean) => void): Promise<void> {
    this.onAvailable = onAvailable;
    this.available = undefined;
    await this.startFrom(0);
    this.settle();
  }

  async stop(): Promise<void> {
    await Promise.all(this.entries.map(entry => this.stopEntry(entry)));
    this.watched.clear();
  }

  async watch(deviceId: string, listener: StatusListener, log: DeviceLogger): Promise<void> {
    this.watched.set(deviceId, { listener, log });
    await Promise.all(this.entries.map((entry, index) => this.watchOn(entry, index, deviceId, listener, log)));
  }

  unwatch(deviceId: string): void {
    this.watched.delete(deviceId);
    this.entries.filter(entry => entry.started).forEach(entry => entry.source.unwatch(deviceId));
  }

  refresh(deviceId: string): void {
    this.entries[this.activeIndex()]?.source.refresh(deviceId);
  }

  private async startFrom(index: number): Promise<void> {
    const entry = this.entries[index];
    if (!entry || entry.started || this.entries.slice(0, index).some(earlier => earlier.available)) {
      return;
    }

    this.log.debug(`Status source ${entry.source.name}: starting`);
    entry.started = true;
    await entry.source.start(available => this.onSourceAvailable(index, available));
    await Promise.all([...this.watched].map(
      ([deviceId, { listener, log }]) => this.watchOn(entry, index, deviceId, listener, log),
    ));

    if (!entry.available) {
      await this.startFrom(index + 1);
    }
  }

  private async watchOn(entry: Entry, index: number, deviceId: string, listener: StatusListener, log: DeviceLogger): Promise<void> {
    if (!entry.started) {
      return;
    }
    await entry.source.watch(deviceId, this.onlyWhenActive(index, listener), log);
  }

  private onlyWhenActive(index: number, listener: StatusListener): StatusListener {
    return {
      status: status => {
        if (this.activeIndex() === index) {
          listener.status(status);
        }
      },
      reachable: reachable => {
        if (this.activeIndex() === index) {
          listener.reachable(reachable);
        }
      },
    };
  }

  private onSourceAvailable(index: number, available: boolean): void {
    const entry = this.entries[index];
    if (!entry.started) {
      return;
    }

    const wasAvailable = entry.available;
    entry.available = available;
    entry.graceTimer = clearTimer(entry.graceTimer);
    if (wasAvailable === available) {
      return;
    }

    this.log.debug(`Status source ${entry.source.name}: ${available ? 'available' : 'unavailable'}`);
    if (!available) {
      entry.graceTimer = setTimeout(() => this.startFrom(index + 1), this.settings.graceMs);
    }
    this.settle();
  }

  private settle(): void {
    const active = this.activeIndex();
    if (active >= 0) {
      this.entries.slice(active + 1).forEach(entry => this.stopEntry(entry));
    }

    const name = this.entries[active]?.source.name;
    if (name !== this.activeName) {
      this.activeName = name;
      this.onActive(name);
    }

    const available = active >= 0;
    if (available === this.available) {
      return;
    }
    this.available = available;
    this.onAvailable(available);
  }

  private async stopEntry(entry: Entry): Promise<void> {
    if (!entry.started) {
      return;
    }
    this.log.debug(`Status source ${entry.source.name}: stopping`);
    entry.started = false;
    entry.available = false;
    entry.graceTimer = clearTimer(entry.graceTimer);
    await entry.source.stop().catch(() => undefined);
  }

  private activeIndex(): number {
    return this.entries.findIndex(entry => entry.available);
  }
}
