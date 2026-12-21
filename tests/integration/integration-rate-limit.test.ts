import { describe, it, expect, beforeAll } from 'vitest';
import { Power, WinixClient, RateLimitError } from 'winix-api';
import { Device } from '../../src/device';
import { DevicePoller } from '../../src/status/device-poller';
import { polledDevice } from './poller';
import { WinixHandler } from '../../src/winix';
import { ENCRYPTION_KEY } from '../../src/settings';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const USERNAME = process.env.WINIX_USERNAME;
const PASSWORD = process.env.WINIX_PASSWORD;
const DEVICE_ID = process.env.WINIX_DEVICE_ID;
const canRun = !!(USERNAME && PASSWORD && DEVICE_ID);

interface LogEntry {
  level: string;
  args: unknown[];
}

function createTestLogger() {
  const entries: LogEntry[] = [];
  return {
    log: {
      debug: (...args: unknown[]) => entries.push({ level: 'debug', args }),
      info: (...args: unknown[]) => entries.push({ level: 'info', args }),
      warn: (...args: unknown[]) => entries.push({ level: 'warn', args }),
      error: (...args: unknown[]) => entries.push({ level: 'error', args }),
    } as any,
    entries,
    hasMessageContaining: (level: string, text: string) =>
      entries.some(e => e.level === level && e.args.some(a => String(a).includes(text))),
  };
}

async function drainUntilRateLimited(client: WinixClient, deviceId: string): Promise<RateLimitError> {
  for (let requestCount = 0; requestCount < 100; requestCount++) {
    try {
      await client.getDeviceStatus(deviceId);
    } catch (e) {
      if (e instanceof RateLimitError) {
        console.log(`Rate limited after ${requestCount} requests`);
        return e;
      }
      throw e;
    }
  }
  throw new Error('Failed to trigger rate limit after 100 requests');
}

// These tests run in order and deliberately push the device over Winix's limit, then wait out the block.
describe.runIf(canRun)('rate limiting integration', () => {
  let identityId: string;
  const { log, hasMessageContaining } = createTestLogger();
  let device: Device;
  let poller: DevicePoller;
  let updateCount = 0;
  let rateLimit: RateLimitError;

  beforeAll(async () => {
    const storagePath = await mkdtemp(path.join(tmpdir(), 'winix-rate-limit-'));
    const handler = new WinixHandler(storagePath, ENCRYPTION_KEY);
    await handler.login(USERNAME!, PASSWORD!);
    identityId = handler.getIdentityId();
  }, 30_000);

  it('should fetch state before the device is rate limited', async () => {
    ({ device, poller } = polledDevice(DEVICE_ID!, 90_000, log, new WinixClient(identityId), () => updateCount++));
    await poller.initialFetch();

    expect(device.hasData()).toBe(true);
  }, 15_000);

  it('should report Winix\'s Retry-After once the device is over its limit', async () => {
    rateLimit = await drainUntilRateLimited(new WinixClient(identityId), DEVICE_ID!);

    expect(rateLimit.retryAfterMs).toBeGreaterThan(0);
  }, 120_000);

  it('should handle rate limit during initialFetch gracefully', async () => {
    const { log: fetchLog, hasMessageContaining: fetchLogged } = createTestLogger();
    const blocked = polledDevice(DEVICE_ID!, 90_000, fetchLog, new WinixClient(identityId));

    await blocked.poller.initialFetch();

    expect(blocked.device.hasData()).toBe(false);
    expect(blocked.device.getPower()).toBe(Power.Off);
    expect(fetchLogged('warn', 'RateLimitError')).toBe(true);
  }, 15_000);

  it('should still send commands while status is blocked', async () => {
    const plasmawave = device.getPlasmawave();

    await expect(device.setPlasmawave(plasmawave)).resolves.toBeUndefined();
    expect(device.getPlasmawave()).toBe(plasmawave);
  }, 15_000);

  it('should stay reachable while rate limited and recover after Retry-After', async () => {
    updateCount = 0;
    poller.start();

    const deadline = Date.now() + rateLimit.retryAfterMs! + 2 * 90_000;
    while (updateCount === 0 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 10_000));
      expect(device.isReachable()).toBe(true);
    }
    poller.stop();

    expect(hasMessageContaining('warn', 'rate limited')).toBe(true);
    expect(updateCount).toBeGreaterThanOrEqual(1);
    expect(device.isReachable()).toBe(true);
  }, 20 * 60_000);
});
