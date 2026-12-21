import { describe, it, expect, afterAll, afterEach, beforeAll } from 'vitest';
import { Power, Mode, Airflow, WinixClient } from 'winix-api';
import { WinixHandler } from '../../src/winix';
import { ENCRYPTION_KEY } from '../../src/settings';
import { PolledDevice, polledDevice } from './poller';
import { WinixPluginAuth } from '../../src/config';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const USERNAME = process.env.WINIX_USERNAME;
const PASSWORD = process.env.WINIX_PASSWORD;
const DEVICE_ID = process.env.WINIX_DEVICE_ID;

const hasCredentials = !!(USERNAME && PASSWORD);

const log = {
  debug: (...args: unknown[]) => console.log('[DEBUG]', ...args),
  info: (...args: unknown[]) => console.log('[INFO]', ...args),
  warn: (...args: unknown[]) => console.log('[WARN]', ...args),
  error: (...args: unknown[]) => console.log('[ERROR]', ...args),
} as any;

describe.runIf(hasCredentials)('plugin integration', () => {
  let storagePath: string;
  let handler: WinixHandler;
  let auth: WinixPluginAuth;

  beforeAll(async () => {
    storagePath = await mkdtemp(path.join(tmpdir(), 'winix-test-'));
  });

  afterAll(async () => {
    await rm(storagePath, { recursive: true, force: true });
  });

  describe('WinixHandler', () => {
    it('should login with real credentials', async () => {
      handler = new WinixHandler(storagePath, ENCRYPTION_KEY);
      auth = await handler.login(USERNAME!, PASSWORD!);

      expect(auth.username).toBe(USERNAME);
      expect(auth.userId).toBeDefined();
      expect(auth.password).toBe(PASSWORD);
    }, 30_000);

    it('should discover devices', async () => {
      const devices = await handler.getDevices();

      expect(devices.length).toBeGreaterThan(0);
      for (const device of devices) {
        expect(device.deviceId).toBeDefined();
        expect(device.modelName).toBeDefined();
        expect(device.deviceAlias).toBeDefined();
      }
    }, 15_000);

    it('should refresh using persisted encrypted token', async () => {
      const handler2 = new WinixHandler(storagePath, ENCRYPTION_KEY);
      await handler2.refresh(auth);

      const devices = await handler2.getDevices();
      expect(devices.length).toBeGreaterThan(0);
    }, 30_000);
  });

  describe.runIf(DEVICE_ID)('Device', () => {
    let client: WinixClient;
    let polled: PolledDevice | undefined;

    afterEach(() => {
      polled?.poller.stop();
    });

    it('should fetch device status on initialFetch', async () => {
      client = new WinixClient(handler.getIdentityId());
      polled = polledDevice(DEVICE_ID!, 30_000, log, client);
      const { device, poller } = polled;

      await poller.initialFetch();

      expect(device.hasData()).toBe(true);
      expect(device.isReachable()).toBe(true);

      const state = device.getState();
      expect([Power.On, Power.Off]).toContain(state.power);
      expect([Mode.Auto, Mode.Manual]).toContain(state.mode);
      expect([Airflow.Low, Airflow.Medium, Airflow.High, Airflow.Turbo, Airflow.Sleep]).toContain(state.airflow);
    }, 15_000);

    it('should receive updates via polling', async () => {
      client = new WinixClient(handler.getIdentityId());
      let updateCount = 0;
      polled = polledDevice(DEVICE_ID!, 60_000, log, client, () => updateCount++);
      const { poller } = polled;
      await poller.initialFetch();
      updateCount = 0;

      poller.start();

      // The first poll lands at a random point inside the first interval.
      await new Promise(r => setTimeout(r, 65_000));
      poller.stop();

      expect(updateCount).toBeGreaterThanOrEqual(1);
    }, 80_000);
  });
});
