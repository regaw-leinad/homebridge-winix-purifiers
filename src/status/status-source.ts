import { DeviceStatus } from 'winix-api';
import { DeviceLogger } from '../logger';

export interface StatusListener {
  status(status: Partial<DeviceStatus>): void;
  reachable(reachable: boolean): void;
}

export interface StatusSource {
  readonly name: string;
  start(onAvailable: (available: boolean) => void): Promise<void>;
  stop(): Promise<void>;
  /** Resolves once the first reading has arrived or been given up on. */
  watch(deviceId: string, listener: StatusListener, log: DeviceLogger): Promise<void>;
  unwatch(deviceId: string): void;
  /** Asks for a fresh reading soon, for example after a command. */
  refresh(deviceId: string): void;
}
