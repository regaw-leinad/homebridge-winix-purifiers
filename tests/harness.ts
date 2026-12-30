import { vi } from 'vitest';
import { createRequire } from 'module';
import type { AxiosResponse, AxiosStatic, InternalAxiosRequestConfig } from 'axios';
import { HomebridgeAPI } from 'homebridge/lib/api';
import { PlatformAccessory } from 'homebridge/lib/platformAccessory';
import { IdentifierCache } from 'hap-nodejs/dist/lib/model/IdentifierCache';
import { Characteristic, CharacteristicValue } from 'homebridge';
import { WinixClient, WinixDevice } from 'winix-api';
import { WinixPurifierAccessory } from '../src/accessory';
import { DeviceOverride, WinixPlatformConfig } from '../src/config';
import { DeviceLogger } from '../src/logger';
import { WinixPurifierPlatform } from '../src/platform';
import { PollingStatusSource } from '../src/status/polling-status-source';
import { pollingSettings } from '../src/status/polling-settings';

export const hap = new HomebridgeAPI().hap;
// The CommonJS axios instance winix-api actually uses; an ESM import would be a separate copy.
export const axios: AxiosStatic = createRequire(require.resolve('winix-api'))('axios');
const { AxiosError } = axios;
const SUCCESS = { resultCode: 'S', resultMessage: 'success' };

/** Stands in for us.api.winix-iot.com behind the real WinixClient. */
export class FakeWinix {
  attributes: Record<string, string> = { A02: '1', A03: '02', A04: '01', A07: '0', A21: '100', S07: '1', S14: '100' };
  latencyMs = 0;
  failControl: Record<string, number> = {};
  /** How many more commands per attribute Winix accepts but the purifier does not apply. */
  dropControl: Record<string, number> = {};
  /** A C710 reports its child lock off with the power, and takes it again while off. */
  clearsChildLockWhenOff = false;
  failStatus = 0;
  requests: string[] = [];

  handle = async (config: InternalAxiosRequestConfig): Promise<AxiosResponse> => {
    const url = config.url!;
    this.requests.push(url);
    if (this.latencyMs) {
      await new Promise(r => setTimeout(r, this.latencyMs));
    }

    if (/\/common\/event\/sttus\/devices\/[^/]+$/.test(url)) {
      if (this.failStatus) {
        this.fail(config, this.failStatus);
      }
      return this.ok(config, { headers: SUCCESS, body: { data: [{ attributes: { ...this.attributes } }] } });
    }

    const control = url.match(/\/common\/control\/devices\/[^/]+\/[^/]+\/(\w+):(\w+)$/);
    if (!control) {
      throw new Error(`unexpected request ${url}`);
    }
    const [, attribute, value] = control;
    if (this.failControl[attribute]) {
      this.fail(config, this.failControl[attribute]);
    }
    if (this.dropControl[attribute] > 0) {
      this.dropControl[attribute]--;
    } else {
      this.attributes[attribute] = value;
      if (attribute === 'A02' && value === '0' && this.clearsChildLockWhenOff) {
        this.attributes.A08 = '0';
      }
    }
    return this.ok(config, { headers: SUCCESS, body: {} });
  };

  controlRequests(): string[] {
    return this.requests.filter(u => u.includes('/control/')).map(u => u.split('/').pop()!);
  }

  statusRequests(): number {
    return this.requests.filter(u => u.includes('/sttus/')).length;
  }

  private fail(config: InternalAxiosRequestConfig, status: number): never {
    const response = { status, statusText: '', headers: {}, config, data: {} } as AxiosResponse;
    throw new AxiosError(`HTTP ${status}`, 'ERR_BAD_RESPONSE', config, null, response);
  }

  private ok(config: InternalAxiosRequestConfig, data: unknown): AxiosResponse {
    return { status: 200, statusText: 'OK', headers: {}, config, data };
  }
}

type HapAccessory = {
  aid: number;
  _assignIDs(cache: IdentifierCache): void;
  on(event: string, listener: (w: { type: string }) => void): void;
  handleSetCharacteristics(connection: unknown, request: unknown, callback: (...args: never[]) => void): void;
};

const connection = { username: 'AA:BB:CC:DD:EE:FF', remoteAddress: 'test' };

export interface SetupOptions {
  config?: WinixPlatformConfig;
  modelId?: string;
  modelName?: string;
  // Pass the accessory from an earlier setup to act as a Homebridge restart.
  accessory?: PlatformAccessory;
  catalogValues?: (modelId: string, attribute: string) => string[] | undefined;
  device?: Partial<WinixDevice>;
  override?: DeviceOverride;
}

export function newAccessory(): PlatformAccessory {
  return new PlatformAccessory('Bedroom', hap.uuid.generate('dev-1'));
}

export async function setupAccessory(options: SetupOptions = {}) {
  const saveAccessory = vi.fn();
  const platform = {
    Service: hap.Service,
    Characteristic: hap.Characteristic,
    HapStatusError: hap.HapStatusError,
    client: new WinixClient('identity-1'),
    catalog: { values: options.catalogValues ?? (() => undefined) },
    saveAccessory,
    withoutCharacteristicWarnings: <T>(_: unknown, fn: () => T) => fn(),
  } as unknown as WinixPurifierPlatform;

  const winixDevice = {
    deviceId: 'dev-1',
    deviceAlias: 'Bedroom',
    modelId: options.modelId ?? 'C545',
    modelName: options.modelName ?? 'C545',
    mcuVer: '1',
    wifiVer: '1',
    ...options.device,
  };
  const accessory = options.accessory ?? newAccessory();
  accessory.context = { ...accessory.context, device: winixDevice } as never;

  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), success: vi.fn(), log: vi.fn() };
  const log = new DeviceLogger(logger as never, winixDevice as never);

  // A listener keeps HAP from printing its "not in required or optional" warnings.
  const hapAccessory = (accessory as unknown as { _associatedHAPAccessory: HapAccessory })._associatedHAPAccessory;
  const warnings: string[] = [];
  hapAccessory.on('characteristic-warning', w => warnings.push(w.type));

  // Hour-long interval keeps scheduled polls out of the way; the plugin's own resync polls still run.
  const config = { pollIntervalSeconds: 3600, ...options.config };
  const source = new PollingStatusSource(platform.client, pollingSettings(config, logger));
  const handler = new WinixPurifierAccessory(platform, config, accessory as never, options.override, log, source);
  await handler.initialize();

  hapAccessory._assignIDs(new IdentifierCache('AA:BB:CC:DD:EE:FF'));
  warnings.length = 0;

  // The entry point HAP's server uses for a characteristic write from iOS.
  const hapWrite = (c: Characteristic, value: CharacteristicValue) => new Promise<number>(resolve => {
    hapAccessory.handleSetCharacteristics(
      connection,
      { characteristics: [{ aid: hapAccessory.aid, iid: c.iid, value }] },
      ((_: unknown, res: { characteristics: { status: number }[] }) => resolve(res.characteristics[0].status)) as never,
    );
  });

  return { handler, accessory, logger, hapWrite, warnings, saveAccessory };
}
