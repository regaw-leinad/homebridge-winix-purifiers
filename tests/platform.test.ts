import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { HomebridgeAPI } from 'homebridge/lib/api';
import { User } from 'homebridge/lib/user';
import { WinixDevice } from 'winix-api';
import { WinixPlatformConfig } from '../src/config';
import { WinixPurifierPlatform } from '../src/platform';
import { PLATFORM_NAME } from '../src/settings';
import { axios, FakeWinix } from './harness';

const winix = vi.hoisted(() => ({
  refresh: vi.fn(),
  getDevices: vi.fn(),
}));

vi.mock('../src/winix', async original => ({
  ...await original<typeof import('../src/winix')>(),
  WinixHandler: class {
    refresh = winix.refresh;
    getDevices = winix.getDevices;
    getIdentityId = () => 'identity-1';
    getModelCatalog = async () => [];
  },
}));

const { NotConfiguredError, RejectedLoginError } = await import('../src/winix');

const purifier = (deviceId: string): WinixDevice => ({
  deviceId, deviceAlias: deviceId, modelId: 'C545', modelName: 'C545', mcuVer: '1', wifiVer: '1',
} as WinixDevice);

const BEDROOM = purifier('bedroom');
const OFFICE = purifier('office');
const FIRST_RETRY_MS = 30_000;
const LONGEST_RETRY_MS = 30 * 60_000;

describe('WinixPurifierPlatform', () => {
  let api: HomebridgeAPI;
  let log: Record<'info' | 'warn' | 'error' | 'debug' | 'success' | 'log', ReturnType<typeof vi.fn>>;
  let platform: WinixPurifierPlatform;
  let registered: string[];
  let removed: string[];

  beforeAll(async () => {
    User.setStoragePath(await mkdtemp(path.join(tmpdir(), 'winix-platform-')));
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    vi.spyOn(Math, 'random').mockReturnValue(0.99);
    axios.defaults.adapter = new FakeWinix().handle;

    winix.refresh.mockReset().mockResolvedValue(undefined);
    winix.getDevices.mockReset().mockResolvedValue([BEDROOM, OFFICE]);

    api = new HomebridgeAPI();
    registered = [];
    removed = [];
    vi.spyOn(api, 'registerPlatformAccessories').mockImplementation((_plugin, _platform, accessories) => {
      registered.push(...accessories.map(a => a.context.device.deviceId));
    });
    vi.spyOn(api, 'unregisterPlatformAccessories').mockImplementation((_plugin, _platform, accessories) => {
      removed.push(...accessories.map(a => a.context.device.deviceId));
    });
    vi.spyOn(api, 'updatePlatformAccessories').mockImplementation(() => undefined);

    log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), success: vi.fn(), log: vi.fn() };
    const config: WinixPlatformConfig = {
      platform: PLATFORM_NAME,
      liveUpdates: false,
      pollIntervalSeconds: 3600,
      auth: { username: 'someone', userId: 'user-1', password: '' },
    };
    platform = new WinixPurifierPlatform(log as never, config, api);
  });

  afterEach(() => {
    axios.defaults.adapter = undefined;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const advancePastFileReads = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
    for (let turn = 0; turn < 20; turn++) {
      await new Promise(resolve => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(0);
    }
  };

  const errors = () => log.error.mock.calls.map(call => call.join(' ')).filter(Boolean);

  it('adds the purifiers Winix lists', async () => {
    await platform.onFinishLaunching();

    expect(registered).toEqual(['bedroom', 'office']);
    expect(errors()).toEqual([]);
  });

  describe('when Winix cannot be reached at startup', () => {
    it('tries again until it gets through', async () => {
      winix.refresh.mockRejectedValueOnce(new Error('getaddrinfo ENOTFOUND'));

      await platform.onFinishLaunching();
      expect(registered).toEqual([]);
      expect(errors()).toEqual([expect.stringContaining('getaddrinfo ENOTFOUND')]);

      await advancePastFileReads(FIRST_RETRY_MS);
      expect(registered).toEqual(['bedroom', 'office']);
    });

    it('tries again when the device list fails', async () => {
      winix.getDevices.mockRejectedValueOnce(new Error('HTTP 503'));

      await platform.onFinishLaunching();
      expect(registered).toEqual([]);

      await advancePastFileReads(FIRST_RETRY_MS);
      expect(registered).toEqual(['bedroom', 'office']);
    });

    it('waits longer after each failure, up to a limit', async () => {
      winix.refresh.mockRejectedValue(new Error('offline'));

      await platform.onFinishLaunching();
      await advancePastFileReads(FIRST_RETRY_MS);
      expect(winix.refresh).toHaveBeenCalledTimes(2);

      await advancePastFileReads(FIRST_RETRY_MS);
      expect(winix.refresh).toHaveBeenCalledTimes(2);
      await advancePastFileReads(FIRST_RETRY_MS);
      expect(winix.refresh).toHaveBeenCalledTimes(3);

      await advancePastFileReads(24 * 60 * 60_000);
      const calls = winix.refresh.mock.calls.length;
      await advancePastFileReads(LONGEST_RETRY_MS);
      expect(winix.refresh).toHaveBeenCalledTimes(calls + 1);
    });

    it('starts the device refresh once, however many tries it took', async () => {
      winix.refresh.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'));

      await platform.onFinishLaunching();
      await advancePastFileReads(3 * FIRST_RETRY_MS);
      expect(winix.getDevices).toHaveBeenCalledTimes(1);

      await advancePastFileReads(60 * 60_000);
      expect(winix.getDevices).toHaveBeenCalledTimes(2);
    });

    it.each([
      ['the account is not linked', new NotConfiguredError()],
      ['Winix rejects the login', new RejectedLoginError('Incorrect username or password.')],
    ])('does not try again when %s', async (_, error) => {
      winix.refresh.mockRejectedValue(error);

      await platform.onFinishLaunching();
      await advancePastFileReads(24 * 60 * 60_000);

      expect(winix.refresh).toHaveBeenCalledTimes(1);
    });
  });

  describe('when a later device list changes', () => {
    it('keeps every accessory when Winix lists no devices', async () => {
      await platform.onFinishLaunching();
      winix.getDevices.mockResolvedValue([]);

      await platform.discoverDevices();

      expect(removed).toEqual([]);
      expect(errors()).toEqual([expect.stringContaining('No Winix devices found')]);
    });

    it('removes a purifier that is gone while others remain', async () => {
      await platform.onFinishLaunching();
      winix.getDevices.mockResolvedValue([BEDROOM]);

      await platform.discoverDevices();

      expect(removed).toEqual(['office']);
    });

    it('keeps every accessory when the device list fails', async () => {
      await platform.onFinishLaunching();
      winix.getDevices.mockRejectedValue(new Error('HTTP 503'));

      await platform.discoverDevices();

      expect(removed).toEqual([]);
    });
  });
});
