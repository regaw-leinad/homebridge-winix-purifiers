import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { API, PlatformAccessory } from 'homebridge';
import { WinixDevice } from 'winix-api';
import { WinixPlatformConfig } from '../src/config';
import { WinixPurifierPlatform } from '../src/platform';
import { PLATFORM_NAME } from '../src/settings';
import { axios, FakeWinix } from './harness';
import { newApi } from './homebridge';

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

const purifier = (deviceId: string, mac: string): WinixDevice => ({
  deviceId, mac, deviceAlias: deviceId, modelId: 'C545', modelName: 'C545', mcuVer: '1', wifiVer: '1',
} as WinixDevice);

const BEDROOM = purifier('bedroom', 'MAC-BEDROOM');
const OFFICE = purifier('office', 'MAC-OFFICE');
const HOUR_MS = 60 * 60_000;
const FIRST_RETRY_MS = 30_000;
const LONGEST_RETRY_MS = 30 * 60_000;

describe('WinixPurifierPlatform', () => {
  let api: API;
  let log: Record<'info' | 'warn' | 'error' | 'debug' | 'success' | 'log', ReturnType<typeof vi.fn>>;
  let platform: WinixPurifierPlatform;
  let registered: string[];
  let removed: string[];
  let accessories: PlatformAccessory[];

  beforeAll(async () => {
    newApi().user.setStoragePath(await mkdtemp(path.join(tmpdir(), 'winix-platform-')));
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    vi.spyOn(Math, 'random').mockReturnValue(0.99);
    axios.defaults.adapter = new FakeWinix().handle;

    winix.refresh.mockReset().mockResolvedValue(undefined);
    winix.getDevices.mockReset().mockResolvedValue([BEDROOM, OFFICE]);

    api = newApi();
    const added: string[] = [];
    const gone: string[] = [];
    registered = added;
    removed = gone;
    const kept: PlatformAccessory[] = [];
    accessories = kept;
    vi.spyOn(api, 'registerPlatformAccessories').mockImplementation((_plugin, _platform, accessories) => {
      added.push(...accessories.map(a => a.context.device.deviceId));
      kept.push(...accessories);
    });
    vi.spyOn(api, 'unregisterPlatformAccessories').mockImplementation((_plugin, _platform, accessories) => {
      gone.push(...accessories.map(a => a.context.device.deviceId));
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

  const until = async (done: () => boolean, stepMs = 0) => {
    const giveUpAt = performance.now() + 10_000;
    while (!done() && performance.now() < giveUpAt) {
      await new Promise(resolve => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(stepMs);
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

      await vi.advanceTimersByTimeAsync(FIRST_RETRY_MS);
      await until(() => registered.length === 2);
      expect(registered).toEqual(['bedroom', 'office']);
    });

    it('tries again when the device list fails', async () => {
      winix.getDevices.mockRejectedValueOnce(new Error('HTTP 503'));

      await platform.onFinishLaunching();
      expect(registered).toEqual([]);

      await vi.advanceTimersByTimeAsync(FIRST_RETRY_MS);
      await until(() => registered.length === 2);
      expect(registered).toEqual(['bedroom', 'office']);
    });

    it('waits longer after each failure, up to a limit', async () => {
      winix.refresh.mockRejectedValue(new Error('offline'));

      await platform.onFinishLaunching();
      await vi.advanceTimersByTimeAsync(FIRST_RETRY_MS);
      expect(winix.refresh).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(FIRST_RETRY_MS);
      expect(winix.refresh).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(FIRST_RETRY_MS);
      expect(winix.refresh).toHaveBeenCalledTimes(3);

      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
      const calls = winix.refresh.mock.calls.length;
      await vi.advanceTimersByTimeAsync(LONGEST_RETRY_MS);
      expect(winix.refresh).toHaveBeenCalledTimes(calls + 1);
    });

    it('starts the device refresh once, however many tries it took', async () => {
      winix.refresh.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'));

      await platform.onFinishLaunching();
      await until(() => registered.length === 2, 1000);
      expect(winix.getDevices).toHaveBeenCalledTimes(1);

      await until(() => winix.getDevices.mock.calls.length > 1, 60_000);
      expect(winix.getDevices).toHaveBeenCalledTimes(2);

      await until(() => winix.getDevices.mock.calls.length > 2, 60_000);
      expect(winix.getDevices).toHaveBeenCalledTimes(3);
    });

    it.each([
      ['the account is not linked', new NotConfiguredError()],
      ['Winix rejects the login', new RejectedLoginError('Incorrect username or password.')],
    ])('does not try again when %s', async (_, error) => {
      winix.refresh.mockRejectedValue(error);

      await platform.onFinishLaunching();
      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);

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

    it('keeps a purifier that one list leaves out', async () => {
      await platform.onFinishLaunching();
      winix.getDevices.mockResolvedValue([BEDROOM]);

      await platform.discoverDevices();

      expect(removed).toEqual([]);
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('C545-office is not on the Winix account anymore'));
    });

    it('removes a purifier only after it stayed off the list for a day', async () => {
      await platform.onFinishLaunching();
      winix.getDevices.mockResolvedValue([BEDROOM]);

      await vi.advanceTimersByTimeAsync(24 * HOUR_MS);
      expect(removed).toEqual([]);

      await vi.advanceTimersByTimeAsync(HOUR_MS);
      expect(removed).toEqual(['office']);
    });

    it('does not remove a purifier for many short lists in a short time', async () => {
      await platform.onFinishLaunching();
      winix.getDevices.mockResolvedValue([BEDROOM]);

      for (let list = 0; list < 10; list++) {
        await platform.discoverDevices();
      }

      expect(removed).toEqual([]);
    });

    it('starts over when the purifier is listed again in between', async () => {
      await platform.onFinishLaunching();
      winix.getDevices.mockResolvedValue([BEDROOM]);
      await vi.advanceTimersByTimeAsync(20 * HOUR_MS);

      winix.getDevices.mockResolvedValue([BEDROOM, OFFICE]);
      await vi.advanceTimersByTimeAsync(HOUR_MS);
      winix.getDevices.mockResolvedValue([BEDROOM]);
      await vi.advanceTimersByTimeAsync(20 * HOUR_MS);

      expect(removed).toEqual([]);
      expect(log.info).toHaveBeenCalledWith('C545-office is back on the Winix account');
    });

    it('does not count an empty list against a purifier', async () => {
      await platform.onFinishLaunching();
      winix.getDevices.mockResolvedValue([]);

      await vi.advanceTimersByTimeAsync(30 * HOUR_MS);

      expect(removed).toEqual([]);
    });

    it('adds a purifier that is new while keeping one that is missing', async () => {
      await platform.onFinishLaunching();
      winix.getDevices.mockResolvedValue([BEDROOM, purifier('kitchen', 'MAC-KITCHEN')]);

      await platform.discoverDevices();

      expect(registered).toEqual(['bedroom', 'office', 'kitchen']);
      expect(removed).toEqual([]);
    });
  });

  describe('when a purifier is paired again under a new device ID', () => {
    const REPAIRED = { ...purifier('office-repaired', 'MAC-OFFICE'), deviceAlias: 'Office' };

    it('keeps its accessory', async () => {
      await platform.onFinishLaunching();
      winix.getDevices.mockResolvedValue([BEDROOM, REPAIRED]);

      await platform.discoverDevices();

      expect(registered).toEqual(['bedroom', 'office']);
      expect(removed).toEqual([]);
      expect(accessories.map(accessory => accessory.context.device.deviceId)).toEqual(['bedroom', 'office-repaired']);
    });

    it('keeps it through later lists', async () => {
      await platform.onFinishLaunching();
      winix.getDevices.mockResolvedValue([BEDROOM, REPAIRED]);

      await vi.advanceTimersByTimeAsync(30 * HOUR_MS);

      expect(registered).toEqual(['bedroom', 'office']);
      expect(removed).toEqual([]);
    });

    it('leaves the accessory of a purifier that is still listed alone', async () => {
      await platform.onFinishLaunching();
      winix.getDevices.mockResolvedValue([BEDROOM, OFFICE, REPAIRED]);

      await platform.discoverDevices();

      expect(registered).toEqual(['bedroom', 'office', 'office-repaired']);
    });
  });

  describe('when an accessory from an earlier run is not on the list at startup', () => {
    it('keeps it', async () => {
      const cached = new api.platformAccessory('Kitchen', api.hap.uuid.generate('kitchen'));
      cached.context.device = purifier('kitchen', 'MAC-KITCHEN');
      platform.configureAccessory(cached);

      await platform.onFinishLaunching();

      expect(removed).toEqual([]);
      expect(registered).toEqual(['bedroom', 'office']);
      expect(cached.context.missing).toMatchObject({ lists: 1 });
    });
  });

  describe('when a later device list fails', () => {
    it('keeps every accessory when the device list fails', async () => {
      await platform.onFinishLaunching();
      winix.getDevices.mockRejectedValue(new Error('HTTP 503'));

      await platform.discoverDevices();

      expect(removed).toEqual([]);
    });
  });
});
