import { WinixClient } from 'winix-api';
import { Device } from '../../src/device';
import { DeviceLogger } from '../../src/logger';
import { DevicePoller } from '../../src/status/device-poller';
import { DEFAULT_POLLING_SETTINGS } from '../../src/status/polling-settings';

export interface PolledDevice {
  device: Device;
  poller: DevicePoller;
}

export function polledDevice(
  deviceId: string,
  intervalMs: number,
  log: DeviceLogger,
  client: WinixClient,
  onUpdate: () => void = () => undefined,
): PolledDevice {
  const device = new Device(deviceId, log, client, { changed: onUpdate, check: () => poller.refresh() });
  const poller = new DevicePoller(deviceId, client, { ...DEFAULT_POLLING_SETTINGS, intervalMs }, {
    status: status => {
      device.apply(status);
      onUpdate();
    },
    reachable: reachable => device.setReachable(reachable),
  }, log);
  return { device, poller };
}
