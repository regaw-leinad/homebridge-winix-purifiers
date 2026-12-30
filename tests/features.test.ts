import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Service, WithUUID } from 'homebridge';
import { PlatformAccessory } from 'homebridge/lib/platformAccessory';
import { WinixModelGroup } from 'winix-api';
import { WinixPurifierAccessory } from '../src/accessory';
import { ModelCatalog } from '../src/catalog';
import { fanSpeeds } from '../src/fan-speeds';
import { axios, FakeWinix, hap, newAccessory, setupAccessory, SetupOptions } from './harness';
import catalogFixture from './fixtures/winix-catalog.json';
import configSchema from '../config.schema.json';

type CatalogModel = { modelName: string; attributes: Record<string, string> };
const MODELS = catalogFixture as Record<string, CatalogModel>;

// Real status payloads.
const C545 = { A02: '1', A03: '01', A04: '01', A05: '01', A07: '1', A21: '2988', S07: '1.0', S08: '92', S14: '30' };
const C710 = {
  A02: '1', A03: '01', A04: '01', A05: '01', A07: '1', A08: '0', A16: '70', A21: '0',
  S03: '1.0', S04: '5', S14: '218', S18: '98',
};

const TILES_BEFORE_DETECTION = {
  exposeAirQuality: true,
  exposeAmbientLight: true,
  exposePlasmawave: true,
  exposeAutoSwitch: true,
  exposeSleepSwitch: true,
};
const EVERYTHING = {
  ...TILES_BEFORE_DETECTION, exposeDisplayLight: true, exposeChildLock: true, exposePollutionLamp: true, exposeUV: true,
  exposeVirtualChildLock: true,
};
// A real status with the two attributes no purifier we have reports.
const XQ = { ...C710, A09: '1', A10: '0' };

const { AirQuality, Brightness, FilterLifeLevel, On, PM10Density, PM2_5Density, RotationSpeed } = hap.Characteristic;
const TILES: Record<string, [WithUUID<typeof Service>, string]> = {
  airQuality: [hap.Service.AirQualitySensor, 'air-quality-sensor'],
  plasmawave: [hap.Service.Switch, 'switch-plasmawave'],
  ambientLight: [hap.Service.LightSensor, 'light-sensor-ambient'],
  displayLight: [hap.Service.Lightbulb, 'light-display'],
  childLock: [hap.Service.Switch, 'switch-child-lock'],
  virtualChildLock: [hap.Service.Switch, 'switch-virtual-child-lock'],
  pollutionLamp: [hap.Service.Switch, 'switch-pollution-lamp'],
  uv: [hap.Service.Switch, 'switch-uv'],
  autoSwitch: [hap.Service.Switch, 'switch-auto'],
  sleepSwitch: [hap.Service.Switch, 'switch-sleep'],
};

const tile = (accessory: PlatformAccessory, name: keyof typeof TILES) => accessory.getServiceById(...TILES[name]);
const tiles = (accessory: PlatformAccessory) => Object.keys(TILES).filter(name => tile(accessory, name));

function catalogGroups(): WinixModelGroup[] {
  return Object.entries(MODELS).map(([modelId, model]) => ({
    modelGroupId: modelId,
    modelId,
    modelGroupName: model.modelName,
    region: 'US',
    modelInfoList: [{
      modelGroupId: modelId,
      modelId,
      modelName: model.modelName,
      productGroup: 'Air01',
      productGroupName: 'Air Purifier (US)',
      controlInfoList: Object.entries(model.attributes).map(([attrId, labels]) => ({
        attrId, attrNm: attrId, attrEnm: attrId, attrVal: labels, attrEval: labels, min: '', max: '', interval: '',
      })),
      sensorInfoList: [],
    }],
  }));
}

/** A status a model could send: every attribute its catalog entry lists, powered on. */
function statusFor(model: CatalogModel): Record<string, string> {
  const attributes: Record<string, string> = {};
  for (const [attribute, labels] of Object.entries(model.attributes)) {
    attributes[attribute] = labels ? labels.split('/')[0].split(':')[0] : '1';
  }
  return { ...attributes, A02: '1', A03: '02', A04: '01' };
}

describe('features from what the purifier reports', () => {
  let winix: FakeWinix;
  let catalog: ModelCatalog;
  let handlers: WinixPurifierAccessory[];

  beforeEach(async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'winix-catalog-'));
    catalog = new ModelCatalog(path.join(directory, 'model-catalog.json'), async () => catalogGroups(), { debug: vi.fn() } as never);
    await catalog.refreshIfStale();

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.spyOn(Math, 'random').mockReturnValue(0.99);
    winix = new FakeWinix();
    axios.defaults.adapter = winix.handle;
    handlers = [];
  });

  afterEach(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
    handlers.forEach(h => h.stop());
    axios.defaults.adapter = undefined;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  async function start(attributes: Record<string, string>, options: SetupOptions = {}) {
    winix.attributes = { ...attributes };
    const s = await setupAccessory({
      config: EVERYTHING,
      catalogValues: (modelId, attribute) => catalog.values(modelId, attribute),
      ...options,
    });
    handlers.push(s.handler);
    winix.requests.length = 0;
    return s;
  }

  describe.each(Object.entries(MODELS))('catalog model %s', (modelId, model) => {
    const listed = (attribute: string) => attribute in model.attributes;

    it('gets exactly the tiles and controls it has attributes for', async () => {
      const { accessory } = await start(statusFor(model), { modelId });

      expect(!!tile(accessory, 'airQuality')).toBe(true);
      expect(!!tile(accessory, 'plasmawave')).toBe(listed('A07'));
      expect(!!tile(accessory, 'ambientLight')).toBe(listed('S14'));
      expect(!!tile(accessory, 'displayLight')).toBe(listed('A16'));
      expect(!!tile(accessory, 'childLock')).toBe(listed('A08'));
      expect(!!tile(accessory, 'virtualChildLock')).toBe(!listed('A08'));
      expect(!!tile(accessory, 'pollutionLamp')).toBe(listed('A09'));
      expect(!!tile(accessory, 'uv')).toBe(listed('A10'));
      expect(tile(accessory, 'airQuality')!.testCharacteristic(PM2_5Density)).toBe(listed('S04'));
    });

    it('has a Sleep switch only if it has Sleep, and its fastest speed at the top of the slider', async () => {
      const airflow = (model.attributes.A04 ?? '').split('/').map(label => label.split(':')[0]);
      const speeds = fanSpeeds(airflow);
      const { accessory, hapWrite } = await start(statusFor(model), { modelId });

      expect(!!tile(accessory, 'sleepSwitch')).toBe(speeds.hasSleep);

      await hapWrite(accessory.getService(hap.Service.AirPurifier)!.getCharacteristic(RotationSpeed), 100);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(winix.controlRequests()).toEqual([`A04:${speeds.speeds.at(-1)}`]);
    });

    it('reports PM10 only when it sends a measurement', async () => {
      const { accessory } = await start(statusFor(model), { modelId });
      const sendsLevel = (model.attributes.S06 ?? '').startsWith('0');

      expect(tile(accessory, 'airQuality')!.testCharacteristic(PM10Density)).toBe(listed('S06') && !sendsLevel);
    });

    it('shows its best and worst air quality as Good and Poor', async () => {
      const levels = model.attributes.A05.split('/').map(label => label.split(':')[0]);

      const best = await start({ ...statusFor(model), A05: levels[0] }, { modelId });
      expect(tile(best.accessory, 'airQuality')!.getCharacteristic(AirQuality).value).toBe(AirQuality.GOOD);

      const worst = await start({ ...statusFor(model), A05: levels[levels.length - 1] }, { modelId });
      expect(tile(worst.accessory, 'airQuality')!.getCharacteristic(AirQuality).value).toBe(AirQuality.POOR);
    });
  });

  describe('upgrading from a version without detection', () => {
    it('keeps the same tiles when Winix answers', async () => {
      winix.failStatus = 503;
      const before = await start(C545, { config: TILES_BEFORE_DETECTION });
      const servicesBefore = [...before.accessory.services];
      expect(tiles(before.accessory)).toEqual(['airQuality', 'plasmawave', 'ambientLight', 'autoSwitch', 'sleepSwitch']);
      expect(before.saveAccessory).not.toHaveBeenCalled();

      winix.failStatus = 0;
      const after = await start(C545, { config: TILES_BEFORE_DETECTION, accessory: before.accessory });

      expect(after.accessory.services).toEqual(servicesBefore);
      expect(after.accessory.context.attributes).toEqual(Object.keys(C545).sort());
      expect(after.saveAccessory).toHaveBeenCalledTimes(1);
    });

    it('removes a tile the purifier has no attribute for, once it has answered', async () => {
      const { A07: _, ...withoutPlasmawave } = C545;
      winix.failStatus = 503;
      const { accessory } = await start(withoutPlasmawave, { config: TILES_BEFORE_DETECTION });
      expect(tile(accessory, 'plasmawave')).toBeDefined();

      winix.failStatus = 0;
      await vi.advanceTimersByTimeAsync(90_000);

      expect(tiles(accessory)).toEqual(['airQuality', 'ambientLight', 'autoSwitch', 'sleepSwitch']);
    });
  });

  describe('restarting', () => {
    it('keeps detected tiles while Winix is not answering', async () => {
      const first = await start(C710, { modelId: 'C710_US' });
      const servicesBefore = [...first.accessory.services];

      winix.failStatus = 503;
      const second = await start(C710, { modelId: 'C710_US', accessory: first.accessory });

      expect(second.accessory.services).toEqual(servicesBefore);
      expect(tile(second.accessory, 'displayLight')).toBeDefined();
      expect(second.saveAccessory).not.toHaveBeenCalled();
    });

    it('does not save again when nothing new is reported', async () => {
      const first = await start(C545);
      const second = await start(C545, { accessory: first.accessory });
      expect(second.saveAccessory).not.toHaveBeenCalled();
    });
  });

  describe('C545', () => {
    it('gets only the virtual child lock as a new tile, even with everything switched on', async () => {
      const { accessory } = await start(C545);

      expect(tiles(accessory)).toEqual([
        'airQuality', 'plasmawave', 'ambientLight', 'virtualChildLock', 'autoSwitch', 'sleepSwitch',
      ]);
      expect(tile(accessory, 'airQuality')!.testCharacteristic(PM2_5Density)).toBe(false);
    });

    it('reads air quality from AQI, not the gas sensor', async () => {
      const { accessory } = await start({ ...C545, A05: '01', S07: '2.5' });
      expect(tile(accessory, 'airQuality')!.getCharacteristic(AirQuality).value).toBe(AirQuality.GOOD);
    });
  });

  describe('name overrides', () => {
    const nameKeys = Object.keys(configSchema.schema.properties.deviceOverrides.items.properties)
      .filter(key => key.startsWith('name') && key !== 'nameDevice' && key !== 'nameVirtualChildLock');

    it('applies every name the settings screen can save', async () => {
      const override = Object.fromEntries(nameKeys.map(key => [key, `Custom ${key}`]));
      const { accessory } = await start(XQ, { modelId: 'C710_US', modelName: 'C710', override: { serialNumber: 'x', ...override } });

      const tileNames = accessory.services.map(s => s.getCharacteristic(hap.Characteristic.Name).value);
      expect(nameKeys).toHaveLength(9);
      for (const key of nameKeys) {
        expect(tileNames).toContain(`Custom ${key}`);
      }
    });
  });

  describe('virtual child lock', () => {
    const POLL_MS = 3_600_000;
    const lock = (accessory: PlatformAccessory) => tile(accessory, 'virtualChildLock')!.getCharacteristic(On);

    it('is left off unless switched on in the config', async () => {
      const { accessory } = await start(C545, { config: TILES_BEFORE_DETECTION });
      expect(tile(accessory, 'virtualChildLock')).toBeUndefined();
    });

    it('is not offered on a purifier with a child lock of its own', async () => {
      const { accessory } = await start(C710, { modelId: 'C710_US', modelName: 'C710' });

      expect(tile(accessory, 'virtualChildLock')).toBeUndefined();
      expect(tile(accessory, 'childLock')).toBeDefined();
    });

    it('is not offered before the purifier has said what it has', async () => {
      winix.failStatus = 503;
      const { accessory } = await start(C545);
      expect(tile(accessory, 'virtualChildLock')).toBeUndefined();
    });

    it('takes the name set for it', async () => {
      const { accessory } = await start(C545, { override: { deviceId: 'x', nameVirtualChildLock: 'Ellie Proof' } });
      expect(tile(accessory, 'virtualChildLock')!.getCharacteristic(hap.Characteristic.Name).value).toBe('Ellie Proof');
    });

    // What a C545 in auto reported with its light sensor covered, then uncovered.
    it('leaves a purifier alone that goes to sleep in the dark and wakes up', async () => {
      const { accessory, hapWrite } = await start(C545);
      await hapWrite(lock(accessory), true);

      winix.attributes.A04 = '06';
      winix.attributes.A07 = '0';
      await vi.advanceTimersByTimeAsync(POLL_MS + 30_000);
      expect(winix.controlRequests()).toEqual([]);

      winix.attributes.A04 = '01';
      winix.attributes.A07 = '1';
      await vi.advanceTimersByTimeAsync(POLL_MS + 30_000);
      expect(winix.controlRequests()).toEqual([]);
    });

    it('puts back a mode press on a sleeping purifier', async () => {
      const { accessory, hapWrite } = await start(C545);
      await hapWrite(lock(accessory), true);

      winix.attributes.A04 = '06';
      winix.attributes.A07 = '0';
      await vi.advanceTimersByTimeAsync(POLL_MS + 30_000);
      winix.attributes.A03 = '02';
      await vi.advanceTimersByTimeAsync(POLL_MS + 30_000);

      expect(winix.controlRequests()).toEqual(['A03:01']);
    });

    it('puts back a change made on the purifier', async () => {
      const { accessory, hapWrite } = await start(C545);
      expect(lock(accessory).value).toBe(false);
      expect(await hapWrite(lock(accessory), true)).toBe(0);

      winix.attributes.A02 = '0';
      await vi.advanceTimersByTimeAsync(POLL_MS + 30_000);

      expect(winix.controlRequests()).toEqual(['A02:1']);
      expect(lock(accessory).value).toBe(true);
    });

    it('leaves the purifier alone while it is off', async () => {
      const { accessory } = await start(C545);
      expect(lock(accessory).value).toBe(false);

      winix.attributes.A02 = '0';
      await vi.advanceTimersByTimeAsync(POLL_MS + 30_000);

      expect(winix.controlRequests()).toEqual([]);
    });

    it('keeps a change made from the Home app', async () => {
      const { accessory, hapWrite } = await start(C545);
      await hapWrite(lock(accessory), true);

      const plasmawave = tile(accessory, 'plasmawave')!.getCharacteristic(On);
      expect(await hapWrite(plasmawave, false)).toBe(0);
      await vi.advanceTimersByTimeAsync(POLL_MS + 30_000);

      expect(winix.controlRequests()).toEqual(['A07:0']);
      expect(plasmawave.value).toBe(false);
    });

    it('is still on after a restart', async () => {
      const first = await start(C545);
      await first.hapWrite(lock(first.accessory), true);
      first.handler.stop();

      const second = await start(C545, { accessory: first.accessory });
      expect(lock(second.accessory).value).toBe(true);
    });

    const A_WHILE_MS = 120_000;
    const locked = async (attributes: Record<string, string> = C545) => {
      const s = await start(attributes);
      await s.hapWrite(lock(s.accessory), true);
      return s;
    };
    /** Someone changes settings on the purifier, and the next poll sees it. */
    const press = async (attributes: Record<string, string>) => {
      Object.assign(winix.attributes, attributes);
      await vi.advanceTimersByTimeAsync(POLL_MS + A_WHILE_MS);
    };
    const lockWarnings = (logger: { warn: ReturnType<typeof vi.fn> }) => logger.warn.mock.calls
      .map(call => call.join(' '))
      .filter(line => line.includes('virtual child lock'));

    it('saves the settings it keeps', async () => {
      const { accessory, saveAccessory } = await locked();

      expect(accessory.context.hold).toEqual({ held: { power: '1', mode: '01', airflow: '01', plasmawave: '1' } });
      expect(saveAccessory).toHaveBeenCalled();
    });

    it('leaves the fan speed to the purifier in auto', async () => {
      await locked();
      await press({ A04: '05' });

      expect(winix.controlRequests()).toEqual([]);
    });

    it('puts the fan speed back in manual', async () => {
      await locked({ ...C545, A03: '02', A04: '03' });
      await press({ A04: '01' });

      expect(winix.controlRequests()).toEqual(['A04:03']);
    });

    it('turns a purifier that was turned off back on as it was', async () => {
      await locked();
      await press({ A02: '0', A07: '0' });

      expect(winix.controlRequests()[0]).toBe('A02:1');
      expect(winix.attributes).toEqual(C545);
    });

    it('keeps settings changed together with turning it on', async () => {
      const { accessory, hapWrite } = await start(C545);
      const plasmawave = tile(accessory, 'plasmawave')!.getCharacteristic(On);

      await Promise.all([hapWrite(plasmawave, false), hapWrite(lock(accessory), true)]);
      await vi.advanceTimersByTimeAsync(A_WHILE_MS);
      expect(winix.controlRequests()).toEqual(['A07:0']);

      await press({ A07: '1' });
      expect(winix.controlRequests()).toEqual(['A07:0', 'A07:0']);
    });

    it('sends a command again when Winix accepts it and the purifier does not act', async () => {
      const { logger } = await locked();
      winix.dropControl.A03 = 1;
      await press({ A03: '02', A07: '0' });

      expect(winix.controlRequests().sort()).toEqual(['A03:01', 'A03:01', 'A07:1']);
      expect(winix.attributes).toEqual(C545);
      expect(lockWarnings(logger)).toEqual([]);
    });

    it('tries the put-back again when the first one fails, and it lands', async () => {
      const { logger } = await locked();
      winix.dropControl.A07 = 3;
      await press({ A07: '0' });

      expect(winix.controlRequests()).toEqual(['A07:1', 'A07:1', 'A07:1', 'A07:1']);
      expect(winix.attributes).toEqual(C545);
      expect(lockWarnings(logger)).toEqual([]);

      await press({ A02: '0' });
      expect(winix.attributes).toEqual(C545);
    });

    it('tries a setting the purifier will not take twice, then keeps what it reports', async () => {
      const { accessory, logger } = await locked();
      winix.dropControl.A07 = 1000;
      await press({ A07: '0' });

      expect(winix.controlRequests()).toEqual(Array(6).fill('A07:1'));
      expect(lockWarnings(logger)).toEqual([
        expect.stringContaining('virtual child lock could not put back plasmawave, keeping what the purifier reports'),
      ]);
      expect(lock(accessory).value).toBe(true);
      expect(accessory.context.hold.held.plasmawave).toBe('0');

      winix.dropControl = {};
      await press({ A07: '1' });
      expect(winix.controlRequests().at(-1)).toBe('A07:0');
    });

    it('still puts the change back once Winix stops refusing the command', async () => {
      const { accessory, logger } = await locked();
      winix.failControl.A07 = 503;
      await press({ A07: '0' });
      expect(winix.attributes.A07).toBe('0');
      expect(lock(accessory).value).toBe(true);
      expect(accessory.context.hold.held.plasmawave).toBe('1');
      expect(lockWarnings(logger).filter(line => line.includes('could not put back'))).toEqual([]);

      winix.failControl = {};
      await vi.advanceTimersByTimeAsync(POLL_MS + A_WHILE_MS);
      expect(winix.attributes).toEqual(C545);
    });

    it('waits for a purifier that cannot be reached, then puts the change back', async () => {
      await locked();
      winix.failStatus = 503;
      await press({ A07: '0' });
      expect(winix.controlRequests()).toEqual([]);

      winix.failStatus = 0;
      await vi.advanceTimersByTimeAsync(POLL_MS + A_WHILE_MS);
      expect(winix.controlRequests()).toEqual(['A07:1']);
    });

    it('puts back a change made while Homebridge was down', async () => {
      const first = await locked();
      first.handler.stop();

      await start({ ...C545, A07: '0' }, { accessory: first.accessory });
      await vi.advanceTimersByTimeAsync(A_WHILE_MS);

      expect(winix.controlRequests()).toEqual(['A07:1']);
    });

    it('stays off after a restart once turned off', async () => {
      const first = await locked();
      await first.hapWrite(lock(first.accessory), false);
      expect(first.accessory.context.hold).toBeUndefined();
      first.handler.stop();

      const second = await start({ ...C545, A07: '0' }, { accessory: first.accessory });
      await vi.advanceTimersByTimeAsync(A_WHILE_MS);

      expect(lock(second.accessory).value).toBe(false);
      expect(winix.controlRequests()).toEqual([]);
    });

    it('turns itself off when its switch is taken out of the config', async () => {
      const first = await locked();
      first.handler.stop();

      const second = await start(C545, { accessory: first.accessory, config: TILES_BEFORE_DETECTION });
      expect(tile(second.accessory, 'virtualChildLock')).toBeUndefined();
      expect(second.accessory.context.hold).toBeUndefined();

      await press({ A02: '0' });
      expect(winix.controlRequests()).toEqual([]);
    });

    it('turns itself off on a purifier found to have a child lock of its own', async () => {
      const accessory = newAccessory();
      accessory.context = { hold: { held: { power: '1', mode: '01', plasmawave: '1' } } } as never;

      await start(C710, { modelId: 'C710_US', modelName: 'C710', accessory });
      expect(accessory.context.hold).toBeUndefined();

      await press({ A07: '0' });
      expect(winix.controlRequests()).toEqual([]);
    });

    it('stays on through a restart where the purifier has not yet said what it has', async () => {
      const accessory = newAccessory();
      const hold = { held: { power: '1', mode: '01', plasmawave: '1' } };
      accessory.context = { hold } as never;
      winix.failStatus = 503;

      await start(C545, { accessory });
      expect(accessory.context.hold).toEqual(hold);
    });

    it('sends nothing more once turned off', async () => {
      const { accessory, hapWrite } = await locked();
      await hapWrite(lock(accessory), false);
      await press({ A02: '0' });

      expect(winix.controlRequests()).toEqual([]);
    });
  });

  describe('PM10', () => {
    const TITAN = { ...C545, S05: '01', S06: '37' };
    const T500 = { ...C545, S05: '02', S06: '02' };
    const pm10 = (accessory: PlatformAccessory) => tile(accessory, 'airQuality')!.getCharacteristic(PM10Density);

    it('shows the measurement and follows it', async () => {
      const { accessory } = await start(TITAN, { modelId: 'TITAN' });
      expect(pm10(accessory).value).toBe(37);

      winix.attributes.S06 = '120';
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(pm10(accessory).value).toBe(120);
    });

    it('is left off a purifier that sends its PM10 level instead', async () => {
      const { accessory } = await start(T500, { modelId: 'T500_AU' });
      expect(tile(accessory, 'airQuality')!.testCharacteristic(PM10Density)).toBe(false);
    });

    it('is known from the catalog at a restart while Winix is not answering', async () => {
      const first = await start(TITAN, { modelId: 'TITAN' });
      tile(first.accessory, 'airQuality')!.removeCharacteristic(pm10(first.accessory));

      winix.failStatus = 503;
      const second = await start(TITAN, { modelId: 'TITAN', accessory: first.accessory });

      expect(tile(second.accessory, 'airQuality')!.testCharacteristic(PM10Density)).toBe(true);
    });

    it('stays off at a restart for a purifier that sends its level', async () => {
      const first = await start(T500, { modelId: 'T500_AU' });

      winix.failStatus = 503;
      const second = await start(T500, { modelId: 'T500_AU', accessory: first.accessory });

      expect(tile(second.accessory, 'airQuality')!.testCharacteristic(PM10Density)).toBe(false);
    });
  });

  describe.each([
    ['pollution lamp', 'pollutionLamp', 'A09'],
    ['UV', 'uv', 'A10'],
  ] as const)('%s switch', (_, name, attribute) => {
    it('shows the state', async () => {
      const on = await start({ ...XQ, [attribute]: '1' });
      expect(tile(on.accessory, name)!.getCharacteristic(On).value).toBe(true);

      const off = await start({ ...XQ, [attribute]: '0' });
      expect(tile(off.accessory, name)!.getCharacteristic(On).value).toBe(false);
    });

    it('turns on and off', async () => {
      const { accessory, hapWrite } = await start({ ...XQ, [attribute]: '0' });
      const toggle = tile(accessory, name)!.getCharacteristic(On);

      expect(await hapWrite(toggle, true)).toBe(0);
      expect(toggle.value).toBe(true);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await hapWrite(toggle, false)).toBe(0);
      await vi.advanceTimersByTimeAsync(10_000);

      expect(winix.controlRequests()).toEqual([`${attribute}:1`, `${attribute}:0`]);
    });

    it('sends nothing when turned on and straight back off', async () => {
      const { accessory, hapWrite } = await start({ ...XQ, [attribute]: '0' });
      const toggle = tile(accessory, name)!.getCharacteristic(On);

      await hapWrite(toggle, true);
      await hapWrite(toggle, false);
      await vi.advanceTimersByTimeAsync(10_000);

      expect(winix.controlRequests()).toEqual([]);
    });

    it('never turns the purifier on', async () => {
      const { accessory, hapWrite } = await start({ ...XQ, A02: '0', [attribute]: '0' });

      await hapWrite(tile(accessory, name)!.getCharacteristic(On), true);
      await vi.advanceTimersByTimeAsync(10_000);

      expect(winix.controlRequests()).toEqual([`${attribute}:1`]);
    });

    it('goes back to off when Winix rejects it', async () => {
      const { accessory, hapWrite } = await start({ ...XQ, [attribute]: '0' });
      winix.failControl[attribute] = 503;
      const toggle = tile(accessory, name)!.getCharacteristic(On);

      expect(await hapWrite(toggle, true)).toBe(0);
      expect(toggle.value).toBe(true);
      await vi.advanceTimersByTimeAsync(10_000);

      expect(toggle.value).toBe(false);
    });

    it('is left off unless switched on in the config', async () => {
      const { accessory } = await start(XQ, { config: TILES_BEFORE_DETECTION });
      expect(tile(accessory, name)).toBeUndefined();
    });
  });

  describe('filter life', () => {
    it.each([
      ['a 9 month model', { modelFilterMaxPeriod: '9', userFilterMaxPeriod: null }, 54],
      ['a 12 month model', { modelFilterMaxPeriod: '12', userFilterMaxPeriod: null }, 65],
      ['a shorter period set in the Winix app', { modelFilterMaxPeriod: '9', userFilterMaxPeriod: '6' }, 31],
      ['a longer period set in the Winix app', { modelFilterMaxPeriod: '9', userFilterMaxPeriod: '12' }, 54],
      ['no period from Winix', {}, 54],
    ])('uses %s', async (_, device, expected) => {
      const { accessory } = await start(C545, { device });
      const purifier = accessory.getService(hap.Service.AirPurifier)!;
      expect(await purifier.getCharacteristic(FilterLifeLevel).handleGetRequest()).toBe(expected);
    });

    it('is empty once the hours pass the period', async () => {
      const { accessory } = await start({ ...C545, A21: '5000' }, { device: { modelFilterMaxPeriod: '9', userFilterMaxPeriod: '6' } });
      const purifier = accessory.getService(hap.Service.AirPurifier)!;
      expect(await purifier.getCharacteristic(FilterLifeLevel).handleGetRequest()).toBe(0);
    });
  });

  describe('C710', () => {
    const startC710 = (attributes: Record<string, string> = C710, options: SetupOptions = {}) =>
      start(attributes, { modelId: 'C710_US', modelName: 'C710', ...options });

    it.each([
      ['01', AirQuality.GOOD],
      ['02', AirQuality.FAIR],
      ['03', AirQuality.INFERIOR],
      ['04', AirQuality.POOR],
    ])('maps AQI %s on its four-level scale', async (aqi, expected) => {
      const { accessory } = await startC710({ ...C710, A05: aqi });
      expect(tile(accessory, 'airQuality')!.getCharacteristic(AirQuality).value).toBe(expected);
    });

    it.each([
      ['01', AirQuality.GOOD],
      ['02', AirQuality.FAIR],
      ['03', AirQuality.POOR],
      ['04', AirQuality.POOR],
    ])('maps AQI %s by position without the catalog', async (aqi, expected) => {
      const { accessory } = await startC710({ ...C710, A05: aqi }, { catalogValues: () => undefined });
      expect(tile(accessory, 'airQuality')!.getCharacteristic(AirQuality).value).toBe(expected);
    });

    it('reports PM2.5 in the air quality tile', async () => {
      const { accessory } = await startC710();
      expect(tile(accessory, 'airQuality')!.getCharacteristic(PM2_5Density).value).toBe(5);
    });

    it('has no display light or child lock unless they are switched on in the config', async () => {
      const { accessory } = await startC710(C710, { config: TILES_BEFORE_DETECTION });
      expect(tiles(accessory)).toEqual(['airQuality', 'plasmawave', 'ambientLight', 'autoSwitch', 'sleepSwitch']);
    });

    describe('child lock', () => {
      it('shows the lock state', async () => {
        const { accessory } = await startC710({ ...C710, A08: '1' });
        expect(tile(accessory, 'childLock')!.getCharacteristic(On).value).toBe(true);
      });

      it('locks and unlocks', async () => {
        const { accessory, hapWrite } = await startC710();
        const lock = tile(accessory, 'childLock')!.getCharacteristic(On);
        expect(lock.value).toBe(false);

        expect(await hapWrite(lock, true)).toBe(0);
        expect(lock.value).toBe(true);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(await hapWrite(lock, false)).toBe(0);
        await vi.advanceTimersByTimeAsync(10_000);

        expect(winix.controlRequests()).toEqual(['A08:1', 'A08:0']);
      });

      it('locks while the purifier is off, without turning it on', async () => {
        const { accessory, hapWrite } = await startC710({ ...C710, A02: '0' });
        const lock = tile(accessory, 'childLock')!.getCharacteristic(On);

        expect(await hapWrite(lock, true)).toBe(0);
        await vi.advanceTimersByTimeAsync(10_000);

        expect(lock.value).toBe(true);
        expect(winix.controlRequests()).toEqual(['A08:1']);
      });

      it('goes back to unlocked when Winix rejects it', async () => {
        const { accessory, hapWrite } = await startC710();
        winix.failControl.A08 = 503;
        const lock = tile(accessory, 'childLock')!.getCharacteristic(On);

        expect(await hapWrite(lock, true)).toBe(0);
        expect(lock.value).toBe(true);
        await vi.advanceTimersByTimeAsync(10_000);

        expect(lock.value).toBe(false);
      });
    });

    describe('persistent child lock', () => {
      const LOCKED = { ...C710, A08: '1' };
      const PERSISTENT = { ...EVERYTHING, persistentChildLock: true };
      const power = (accessory: PlatformAccessory) =>
        accessory.getService(hap.Service.AirPurifier)!.getCharacteristic(hap.Characteristic.Active);
      const lock = (accessory: PlatformAccessory) => tile(accessory, 'childLock')!.getCharacteristic(On);
      const lockRequests = () => winix.controlRequests().filter(request => request.startsWith('A08'));
      const startLocked = async (config: SetupOptions['config'] = PERSISTENT, options: SetupOptions = {}) => {
        winix.clearsChildLockWhenOff = true;
        return startC710(LOCKED, { config, ...options });
      };
      const turn = async (s: Awaited<ReturnType<typeof startLocked>>, on: boolean) => {
        expect(await s.hapWrite(power(s.accessory), on ? 1 : 0)).toBe(0);
        await vi.advanceTimersByTimeAsync(20_000);
      };

      it('leaves the purifier unlocked after turning off unless it is switched on in the config', async () => {
        const s = await startLocked(EVERYTHING);

        await turn(s, false);

        expect(lockRequests()).toEqual([]);
        expect(lock(s.accessory).value).toBe(false);
      });

      it('locks the purifier again when it is turned off', async () => {
        const s = await startLocked();

        await turn(s, false);

        expect(lockRequests()).toEqual(['A08:1']);
        expect(winix.attributes.A02).toBe('0');
        expect(lock(s.accessory).value).toBe(true);
      });

      it('stays locked through turning it back on', async () => {
        const s = await startLocked();

        await turn(s, false);
        await turn(s, true);

        expect(lockRequests()).toEqual(['A08:1']);
        expect(lock(s.accessory).value).toBe(true);
      });

      it('keeps an unlock from the Home app', async () => {
        const s = await startLocked();

        expect(await s.hapWrite(lock(s.accessory), false)).toBe(0);
        await vi.advanceTimersByTimeAsync(10_000);
        await turn(s, false);
        await turn(s, true);

        expect(lockRequests()).toEqual(['A08:0']);
        expect(lock(s.accessory).value).toBe(false);
      });

      it('works without the child lock switch', async () => {
        const s = await startLocked({ ...TILES_BEFORE_DETECTION, persistentChildLock: true });

        await turn(s, false);

        expect(lockRequests()).toEqual(['A08:1']);
      });

      it('still locks again after a restart', async () => {
        const first = await startLocked();
        first.handler.stop();

        const second = await startLocked(PERSISTENT, { accessory: first.accessory });
        await turn(second, false);

        expect(lockRequests()).toEqual(['A08:1']);
      });

      it('forgets the lock when it is switched off in the config', async () => {
        const first = await startLocked();
        first.handler.stop();

        const second = await startLocked(EVERYTHING, { accessory: first.accessory });

        expect(second.accessory.context.persistentLock).toBeUndefined();
      });
    });

    describe('display light', () => {
      async function startLight(attributes: Record<string, string> = C710) {
        const s = await startC710(attributes);
        const light = tile(s.accessory, 'displayLight')!;
        return { ...s, on: light.getCharacteristic(On), brightness: light.getCharacteristic(Brightness) };
      }

      it('shows the display level', async () => {
        const { on, brightness } = await startLight();
        expect(on.value).toBe(true);
        expect(brightness.value).toBe(70);
      });

      it.each([
        [1, '30'], [50, '30'], [51, '70'], [84, '70'], [85, '100'], [100, '100'],
      ])('snaps brightness %i to Winix level %s', async (percent, level) => {
        const { brightness, hapWrite } = await startLight({ ...C710, A16: level === '70' ? '30' : '70' });

        await hapWrite(brightness, percent);
        await vi.advanceTimersByTimeAsync(10_000);

        expect(winix.controlRequests()).toEqual([`A16:${level}`]);
        expect(brightness.value).toBe(Number(level));
      });

      it('turns off, and back on at the level it had', async () => {
        const { on, brightness, hapWrite } = await startLight({ ...C710, A16: '30' });

        await hapWrite(on, false);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(on.value).toBe(false);
        expect(brightness.value).toBe(30);

        await hapWrite(on, true);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(winix.controlRequests()).toEqual(['A16:0', 'A16:30']);
        expect(on.value).toBe(true);
      });

      it('sends one command when HomeKit writes On and Brightness together', async () => {
        const { on, brightness, hapWrite } = await startLight({ ...C710, A16: '0' });

        await hapWrite(on, true);
        await hapWrite(brightness, 100);
        await vi.advanceTimersByTimeAsync(10_000);

        expect(winix.controlRequests()).toEqual(['A16:100']);
      });

      it('sends nothing when the level does not change', async () => {
        const { brightness, hapWrite } = await startLight();

        await hapWrite(brightness, 75);
        await vi.advanceTimersByTimeAsync(10_000);

        expect(winix.controlRequests()).toEqual([]);
        expect(brightness.value).toBe(70);
      });

      it('never turns the purifier on', async () => {
        const { on, hapWrite } = await startLight({ ...C710, A02: '0' });
        expect(on.value).toBe(false);

        await hapWrite(on, true);
        await vi.advanceTimersByTimeAsync(10_000);

        expect(winix.controlRequests()).toEqual([]);
        expect(on.value).toBe(false);
      });

      it('checks a change with one status request', async () => {
        const { brightness, hapWrite } = await startLight();

        await hapWrite(brightness, 100);
        await vi.advanceTimersByTimeAsync(60_000);

        expect(winix.statusRequests()).toBe(1);
      });

      it('reverts and warns when Winix rejects the change', async () => {
        const { brightness, hapWrite, logger } = await startLight();
        winix.failControl.A16 = 503;

        await hapWrite(brightness, 100);
        expect(brightness.value).toBe(100);
        await vi.advanceTimersByTimeAsync(10_000);

        expect(brightness.value).toBe(70);
        expect(logger.warn.mock.calls.filter(c => String(c[0]).includes('brightness'))).toHaveLength(1);
      });
    });
  });
});

describe('newAccessory', () => {
  it('starts with no purifier tiles', () => {
    expect(tiles(newAccessory())).toEqual([]);
  });
});
