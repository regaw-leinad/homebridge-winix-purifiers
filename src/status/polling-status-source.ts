import { WinixClient } from 'winix-api';
import { DeviceLogger } from '../logger';
import { DevicePoller } from './device-poller';
import { PollingSettings } from './polling-settings';
import { StatusListener, StatusSource } from './status-source';

export class PollingStatusSource implements StatusSource {

  readonly name = 'polling';
  private readonly pollers = new Map<string, DevicePoller>();

  constructor(
    private readonly client: WinixClient,
    private readonly settings: PollingSettings,
  ) {
  }

  async start(onAvailable: (available: boolean) => void): Promise<void> {
    onAvailable(true);
  }

  async stop(): Promise<void> {
    this.pollers.forEach(poller => poller.stop());
    this.pollers.clear();
  }

  async watch(deviceId: string, listener: StatusListener, log: DeviceLogger): Promise<void> {
    this.unwatch(deviceId);
    const poller = new DevicePoller(deviceId, this.client, this.settings, listener, log);
    this.pollers.set(deviceId, poller);
    await poller.initialFetch();
    poller.start();
  }

  unwatch(deviceId: string): void {
    this.pollers.get(deviceId)?.stop();
    this.pollers.delete(deviceId);
  }

  refresh(deviceId: string): void {
    this.pollers.get(deviceId)?.refresh();
  }
}
