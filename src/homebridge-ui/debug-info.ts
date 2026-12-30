import { WinixDevice, WinixModel, WinixModelAttribute, WinixModelGroup } from 'winix-api';
import { WinixPlatformConfig } from '../config';

export interface DebugInfoSource {
  getDevices(): Promise<WinixDevice[]>;
  getModelCatalog(): Promise<WinixModelGroup[]>;
  getStatus(deviceId: string): Promise<Record<string, string>>;
}

type Settings = Omit<WinixPlatformConfig, 'auth' | 'deviceOverrides'>;

export interface DebugConfig extends Settings {
  deviceOverrides: number;
}

export interface DebugCatalogEntry {
  controls: Record<string, string>;
  sensors: Record<string, string>;
  filters: string[];
}

export interface DebugDevice {
  model: string;
  modelId: string;
  productGroup: string;
  wifiVersion: string;
  mcuVersion: string;
  status?: Record<string, string>;
  statusError?: string;
  catalog?: DebugCatalogEntry;
}

export interface DebugInfo {
  config: DebugConfig;
  devices: DebugDevice[];
  catalogError?: string;
}

// Listed by name so nothing else in the config (login, bridge pin, device IDs, names) can get into a report.
const SETTINGS: Record<keyof Settings, true> = {
  exposeAirQuality: true,
  exposeAmbientLight: true,
  exposePlasmawave: true,
  exposeAutoSwitch: true,
  exposeSleepSwitch: true,
  exposeDisplayLight: true,
  exposeChildLock: true,
  persistentChildLock: true,
  exposeVirtualChildLock: true,
  exposePollutionLamp: true,
  exposeUV: true,
  filterReplacementIndicatorPercentage: true,
  liveUpdates: true,
  liveReportIntervalSeconds: true,
  pollIntervalSeconds: true,
  deviceRefreshIntervalMinutes: true,
};

export async function collectDebugInfo(source: DebugInfoSource, config: WinixPlatformConfig = {}): Promise<DebugInfo> {
  const devices = await source.getDevices();
  const info: DebugInfo = { config: toDebugConfig(config), devices: [] };

  let models: WinixModel[] = [];
  try {
    models = (await source.getModelCatalog()).flatMap(group => group.modelInfoList ?? []);
  } catch (e: unknown) {
    info.catalogError = getErrorMessage(e);
  }

  for (const device of devices) {
    info.devices.push(await toDebugDevice(source, device, models.find(m => m.modelId === device.modelId)));
  }

  return info;
}

function toDebugConfig(config: WinixPlatformConfig): DebugConfig {
  const settings = Object.fromEntries(
    Object.keys(SETTINGS)
      .filter(key => config[key as keyof Settings] !== undefined)
      .map(key => [key, config[key as keyof Settings]]),
  ) as Settings;

  return { ...settings, deviceOverrides: config.deviceOverrides?.length ?? 0 };
}

async function toDebugDevice(source: DebugInfoSource, device: WinixDevice, model?: WinixModel): Promise<DebugDevice> {
  const debugDevice: DebugDevice = {
    model: device.modelName,
    modelId: device.modelId,
    productGroup: device.productGroup,
    wifiVersion: device.wifiVer,
    mcuVersion: device.mcuVer,
  };

  try {
    debugDevice.status = await source.getStatus(device.deviceId);
  } catch (e: unknown) {
    debugDevice.statusError = getErrorMessage(e);
  }

  if (model) {
    debugDevice.catalog = toCatalogEntry(model);
  }

  return debugDevice;
}

function toCatalogEntry(model: WinixModel): DebugCatalogEntry {
  return {
    controls: toLabels(model.controlInfoList ?? []),
    sensors: toLabels(model.sensorInfoList ?? []),
    filters: (model.filterInfoList ?? []).map(f => `${f.filterNameEn || f.filterName}: ${f.filterMaxLife}h`),
  };
}

function toLabels(attributes: WinixModelAttribute[]): Record<string, string> {
  return Object.fromEntries(attributes.map(a => [a.attrId, `${a.attrEnm || a.attrNm}: ${a.attrEval || a.attrVal || ''}`]));
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
