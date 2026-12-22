import { describe, expect, it } from 'vitest';
import { collectDebugInfo, DebugInfoSource } from '../../src/homebridge-ui/debug-info';
import { WinixDevice, WinixModelGroup } from 'winix-api';
import { WinixPlatformConfig } from '../../src/config';

const DEVICE_ID = 'F6E5D4C3B2A1_abc123';
const MAC = 'F6E5D4C3B2A1';
const ALIAS = 'Nursery';

const device = {
  deviceId: DEVICE_ID,
  mac: MAC,
  deviceAlias: ALIAS,
  modelId: 'C545_US',
  modelName: 'C545',
  productGroup: 'Air01',
  wifiVer: '1.0.3',
  mcuVer: '1.0.9',
} as WinixDevice;

const catalog = [{
  modelInfoList: [{
    modelId: 'C545_US',
    controlInfoList: [{ attrId: 'A02', attrEnm: 'Power', attrVal: '0:끔/1:켬', attrEval: '0:OFF/1:ON' }],
    sensorInfoList: [{ attrId: 'S08', attrEnm: 'Gas Sensor Value', attrVal: '', attrEval: null }],
    filterInfoList: [{ filterSeq: 1, filterName: '헤파', filterNameEn: 'HEPA Filter', filterMaxLife: 6480 }],
  }],
}] as WinixModelGroup[];

const status = { A02: '1', A03: '01', S08: '112' };

function source(overrides: Partial<DebugInfoSource> = {}): DebugInfoSource {
  return {
    getDevices: async () => [device],
    getModelCatalog: async () => catalog,
    getStatus: async () => status,
    ...overrides,
  };
}

describe('collectDebugInfo', () => {
  it('reports the model, raw status and catalog entry of each purifier', async () => {
    const info = await collectDebugInfo(source());

    expect(info.devices).toEqual([{
      model: 'C545',
      modelId: 'C545_US',
      productGroup: 'Air01',
      wifiVersion: '1.0.3',
      mcuVersion: '1.0.9',
      status,
      catalog: {
        controls: { A02: 'Power: 0:OFF/1:ON' },
        sensors: { S08: 'Gas Sensor Value: ' },
        filters: ['HEPA Filter: 6480h'],
      },
    }]);
  });

  it('asks for the status of the right purifier', async () => {
    const asked: string[] = [];
    await collectDebugInfo(source({
      getStatus: async (deviceId) => {
        asked.push(deviceId);
        return status;
      },
    }));

    expect(asked).toEqual([DEVICE_ID]);
  });

  it('keeps identifiers, names and the login out of the report', async () => {
    const config = {
      platform: 'WinixPurifiers',
      name: 'My Winix',
      _bridge: { username: '0E:11:22:33:44:55', pin: '123-45-678' },
      auth: { username: 'someone@example.com', password: 'encrypted-password', userId: 'user-id-1' },
      deviceOverrides: [{ deviceId: DEVICE_ID, nameDevice: 'Baby Room Purifier', serialNumber: 'SN-1' }],
      liveUpdates: false,
      pollIntervalSeconds: 45,
    } as WinixPlatformConfig;

    const info = await collectDebugInfo(source(), config);
    const text = JSON.stringify(info);

    expect(info.config).toEqual({ liveUpdates: false, pollIntervalSeconds: 45, deviceOverrides: 1 });
    for (const secret of [
      DEVICE_ID, MAC, ALIAS, 'someone@example.com', 'encrypted-password', 'user-id-1',
      'Baby Room Purifier', 'SN-1', '123-45-678', '0E:11:22:33:44:55', 'My Winix',
    ]) {
      expect(text).not.toContain(secret);
    }
  });

  it('reports a status failure for one purifier and still returns the rest', async () => {
    const info = await collectDebugInfo(source({
      getStatus: async () => {
        throw new Error('no data');
      },
    }));

    expect(info.devices[0].status).toBeUndefined();
    expect(info.devices[0].statusError).toBe('no data');
    expect(info.devices[0].catalog).toBeDefined();
  });

  it('reports a catalog failure and still returns each status', async () => {
    const info = await collectDebugInfo(source({
      getModelCatalog: async () => {
        throw new Error('user is not valid');
      },
    }));

    expect(info.catalogError).toBe('user is not valid');
    expect(info.devices[0].status).toEqual(status);
    expect(info.devices[0].catalog).toBeUndefined();
  });

  it('leaves out the catalog entry for a model Winix does not list', async () => {
    const info = await collectDebugInfo(source({ getModelCatalog: async () => [] }));

    expect(info.devices[0].catalog).toBeUndefined();
  });

  it('fails when the purifier list cannot be read', async () => {
    await expect(collectDebugInfo(source({
      getDevices: async () => {
        throw new Error('offline');
      },
    }))).rejects.toThrow('offline');
  });
});
