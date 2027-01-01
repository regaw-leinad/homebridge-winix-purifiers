import { Logger } from 'homebridge';
import { WinixEvent } from 'winix-api';
import { DeviceLogger } from '../logger';
import { LiveDevice, StatusRequester } from './live-device';
import { LiveSettings } from './live-settings';
import { StatusListener, StatusSource } from './status-source';

export interface EventStream {
  connect(): Promise<void>;
  close(): Promise<void>;
  on(event: 'event', listener: (event: WinixEvent) => void): unknown;
  on(event: 'close', listener: (error?: Error) => void): unknown;
}

/** Told what the connection shows about which purifiers are on the account. */
export interface PurifierSightings {
  /** A report came from a purifier that is not watched. */
  unknown(deviceId: string): void;
  /** Winix answered that a watched purifier is not registered. */
  unregistered(deviceId: string): void;
}

export class LiveStatusSource implements StatusSource {

  readonly name = 'live';
  private readonly devices = new Map<string, LiveDevice>();
  private onAvailable: (available: boolean) => void = () => undefined;
  private available?: boolean;
  private running = false;
  private connected = false;
  // Connected, but no purifier answers. Only a message from one clears it.
  private quiet = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectDelayMs: number;

  constructor(
    private readonly stream: EventStream,
    private readonly requester: StatusRequester,
    private readonly settings: LiveSettings,
    private readonly log: Logger,
    private readonly sightings: PurifierSightings,
  ) {
    this.reconnectDelayMs = settings.reconnectMinMs;
    stream.on('event', event => this.onEvent(event));
    stream.on('close', error => this.onClose(error));
  }

  async start(onAvailable: (available: boolean) => void): Promise<void> {
    this.onAvailable = onAvailable;
    this.available = undefined;
    this.running = true;
    await this.connect();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.connected = false;
    this.clearReconnect();
    this.devices.forEach(device => device.pause());
    this.devices.clear();
    await this.stream.close().catch(() => undefined);
  }

  async watch(deviceId: string, listener: StatusListener, log: DeviceLogger): Promise<void> {
    this.unwatch(deviceId);
    const device = new LiveDevice(
      deviceId, this.requester, this.settings, listener, log,
      () => this.onMissedReply(), () => this.sightings.unregistered(deviceId),
    );
    this.devices.set(deviceId, device);
    if (!this.connected) {
      return;
    }
    await device.resume();
  }

  unwatch(deviceId: string): void {
    this.devices.get(deviceId)?.pause();
    this.devices.delete(deviceId);
  }

  refresh(deviceId: string): void {
    if (!this.connected) {
      return;
    }
    this.devices.get(deviceId)?.refresh();
  }

  private async connect(): Promise<void> {
    try {
      await this.stream.connect();
    } catch (e: unknown) {
      this.log.debug(`Live updates: could not connect (${(e as Error).message})`);
      this.reportAvailable();
      this.scheduleReconnect();
      return;
    }

    if (!this.running) {
      await this.stream.close().catch(() => undefined);
      return;
    }

    this.log.debug('Live updates: connected');
    this.connected = true;
    this.reportAvailable();
    await Promise.all([...this.devices.values()].map(device => device.resume()));
  }

  private onEvent(event: WinixEvent): void {
    if (!this.running) {
      return;
    }
    const device = this.devices.get(event.deviceId);
    if (!device) {
      // A purifier paired or shared since the list was read reports like any other.
      if (event.type === 'attributes') {
        this.sightings.unknown(event.deviceId);
      }
      return;
    }

    if (event.type === 'attributes') {
      this.reconnectDelayMs = this.settings.reconnectMinMs;
      this.quiet = false;
      this.reportAvailable();
    }
    device.handle(event);
  }

  private onClose(error?: Error): void {
    if (!this.running) {
      return;
    }
    this.log.debug(`Live updates: connection closed${error ? ` (${error.message})` : ''}`);
    this.disconnected();
  }

  private onMissedReply(): void {
    if (!this.connected || !this.noneAnswering()) {
      return;
    }
    this.log.debug('Live updates: no purifier is answering, reconnecting');
    this.quiet = true;
    this.stream.close().catch(() => undefined);
    this.disconnected();
  }

  private noneAnswering(): boolean {
    const devices = [...this.devices.values()];
    return devices.some(device => device.silent) && !devices.some(device => device.healthy);
  }

  private disconnected(): void {
    this.connected = false;
    this.devices.forEach(device => device.pause());
    this.reportAvailable();
    this.scheduleReconnect();
  }

  private reportAvailable(): void {
    const available = this.connected && !this.quiet;
    if (available === this.available) {
      return;
    }
    this.available = available;
    this.onAvailable(available);
  }

  private scheduleReconnect(): void {
    this.clearReconnect();
    const delayMs = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(delayMs * 2, this.settings.reconnectMaxMs);
    this.reconnectTimer = setTimeout(() => this.connect(), delayMs);
  }

  private clearReconnect(): void {
    if (!this.reconnectTimer) {
      return;
    }
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }
}
