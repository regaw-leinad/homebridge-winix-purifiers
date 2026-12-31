import {
  AccessoryEventTypes,
  API,
  APIEvent,
  Categories,
  DynamicPlatformPlugin,
  Logger,
  PlatformAccessory,
  PlatformConfig,
  UnknownContext,
} from 'homebridge';
import {
  NotConfiguredError, RejectedLoginError, STORAGE_DIRECTORY_NAME, UnauthenticatedError, WinixHandler,
} from './winix';
import { ModelCatalog } from './catalog';
import { isPurifier } from './purifiers';
import path from 'node:path';
import { ENCRYPTION_KEY, PLATFORM_NAME, PLUGIN_NAME } from './settings';
import { DeviceOverride, WinixPlatformConfig, WinixPluginAuth } from './config';
import { WinixPurifierAccessory } from './accessory';
import { WinixClient, WinixDevice, WinixEventStream } from 'winix-api';
import { DeviceLogger } from './logger';
import { PersistentLockState } from './control/persistent-child-lock';
import { HoldState } from './control/settings-hold';
import { assertError } from './errors';
import { decrypt } from './encryption';
import { StatusSource } from './status/status-source';
import { PollingStatusSource } from './status/polling-status-source';
import { pollingSettings } from './status/polling-settings';
import { LiveStatusSource } from './status/live-status-source';
import { liveSettings } from './status/live-settings';
import { DEFAULT_FAILOVER_SETTINGS, FailoverStatusSource } from './status/failover-status-source';
import { loadInstallId } from './status/install-id';
import { UpdateMode } from './status/update-mode';

const DEFAULT_DEVICE_REFRESH_INTERVAL_MINUTES = 60;
const FIRST_START_RETRY_MS = 30 * 1000;
const LONGEST_START_RETRY_MS = 30 * 60 * 1000;
const CATALOG_FILE_NAME = 'model-catalog.json';
const INSTALL_ID_FILE_NAME = 'install-id';

export interface DeviceContext extends UnknownContext {
  device: WinixDevice;
  attributes?: string[];
  hold?: HoldState;
  persistentLock?: PersistentLockState;
}

export class WinixPurifierPlatform implements DynamicPlatformPlugin {

  public readonly Service = this.api.hap.Service;
  public readonly Characteristic = this.api.hap.Characteristic;
  public readonly HapStatusError = this.api.hap.HapStatusError;

  private readonly config: WinixPlatformConfig;
  private readonly accessories: Map<string, PlatformAccessory<DeviceContext>>;
  private readonly handlers: Map<string, WinixPurifierAccessory>;
  private readonly deviceOverrides: Map<string, DeviceOverride>;
  private readonly skipped = new Set<string>();
  client!: WinixClient;
  private statusSource!: StatusSource;
  readonly catalog: ModelCatalog;
  private winix: WinixHandler;

  constructor(
    private readonly log: Logger,
    readonly platformConfig: PlatformConfig,
    private readonly api: API,
  ) {
    this.config = platformConfig as WinixPlatformConfig;
    this.accessories = new Map<string, PlatformAccessory<DeviceContext>>();
    this.handlers = new Map<string, WinixPurifierAccessory>();
    this.deviceOverrides = (this.config.deviceOverrides ?? [])
      .reduce((m, o) => m.set(o.deviceId, o), new Map<string, DeviceOverride>());
    this.winix = new WinixHandler(api.user.storagePath(), ENCRYPTION_KEY);
    this.catalog = new ModelCatalog(
      path.join(api.user.storagePath(), STORAGE_DIRECTORY_NAME, CATALOG_FILE_NAME),
      () => this.winix.getModelCatalog(),
      log,
    );

    this.api.on(APIEvent.DID_FINISH_LAUNCHING, this.onFinishLaunching.bind(this));
  }

  async onFinishLaunching(): Promise<void> {
    if (!this.config.auth) {
      this.notConfigured();
      return;
    }

    // decrypt the password in memory if there is one
    if (this.config.auth.password) {
      try {
        this.config.auth.password = await decrypt(this.config.auth.password, ENCRYPTION_KEY);
      } catch (e: unknown) {
        this.log.error('error decrypting Winix login password from config:', e);
      }
    }

    await this.start(this.config.auth);
  }

  private async start(auth: WinixPluginAuth, attempt = 0): Promise<void> {
    try {
      await this.connect(auth);
    } catch (e: unknown) {
      if (e instanceof NotConfiguredError || e instanceof UnauthenticatedError) {
        this.notConfigured();
        return;
      }

      assertError(e);
      if (e instanceof RejectedLoginError) {
        this.log.error('Winix rejected the login:', e.message);
        this.notConfigured();
        return;
      }

      const retryMs = Math.min(FIRST_START_RETRY_MS * 2 ** attempt, LONGEST_START_RETRY_MS);
      this.log.error(`error getting devices: ${e.message}. Trying again in ${Math.round(retryMs / 1000)} seconds.`);
      setTimeout(() => void this.start(auth, attempt + 1), retryMs);
      return;
    }

    this.catalog.startRefreshing();

    // refresh devices on the configured interval
    const refreshIntervalMs = (this.config.deviceRefreshIntervalMinutes ?? DEFAULT_DEVICE_REFRESH_INTERVAL_MINUTES) * 60 * 1000;
    setInterval(async () => await this.discoverDevices(), refreshIntervalMs);
  }

  private async connect(auth: WinixPluginAuth): Promise<void> {
    await this.winix.refresh(auth);

    if (!this.statusSource) {
      this.client = new WinixClient(this.winix.getIdentityId());
      const statusSource = await this.createStatusSource();
      await statusSource.start(available => this.log.debug('Status source available:', available));
      this.statusSource = statusSource;
    }

    await this.catalog.load();
    await this.syncDevices();
  }

  private async createStatusSource(): Promise<StatusSource> {
    const settings = pollingSettings(this.config, this.log);
    const polling = new PollingStatusSource(this.client, settings);
    if (this.config.liveUpdates === false) {
      return polling;
    }
    const updates = new UpdateMode(this.log, settings.intervalMs / 1000);

    const installIdPath = path.join(this.api.user.storagePath(), STORAGE_DIRECTORY_NAME, INSTALL_ID_FILE_NAME);
    const stream = new WinixEventStream(this.winix, { clientInstanceId: await loadInstallId(installIdPath) });
    const live = new LiveStatusSource(stream, this.client, liveSettings(this.config, this.log), this.log);
    return new FailoverStatusSource([live, polling], DEFAULT_FAILOVER_SETTINGS, this.log, mode => updates.changed(mode));
  }

  async discoverDevices(): Promise<void> {
    try {
      await this.syncDevices();
    } catch (e: unknown) {
      if (e instanceof UnauthenticatedError) {
        this.notConfigured();
        return;
      }

      assertError(e);
      this.log.error('error getting devices:', e.message);
    }
  }

  private async syncDevices(): Promise<void> {
    this.log.debug('Starting device discovery...');
    let devices = await this.winix.getDevices();

    for (const device of devices.filter(device => !isPurifier(device) && !this.skipped.has(device.deviceId))) {
      this.skipped.add(device.deviceId);
      this.log.info(`Skipping ${device.deviceAlias}: a ${device.modelName} is not an air purifier`);
    }
    devices = devices.filter(isPurifier);

    if (devices.length === 0) {
      this.log.error('No Winix devices found. Please add devices to your Winix account.');
      return;
    }

    const discoveredUUIDs = new Set<string>();

    for (const device of devices) {
      const uuid = this.api.hap.uuid.generate(device.deviceId);
      let accessory = this.accessories.get(uuid);
      this.log.debug('Found', accessory ? 'existing' : 'new', 'accessory:', this.logName(device));

      if (accessory && this.handlers.has(uuid)) {
        // Existing device on refresh: update metadata only, keep handler + polling loop
        accessory.context.device = device;
        this.api.updatePlatformAccessories([accessory]);
      } else if (accessory) {
        // First boot with cached accessory: create handler
        accessory.context.device = device;
        const handler = await this.createNewAccessoryHandler(accessory);
        this.handlers.set(uuid, handler);
        this.api.updatePlatformAccessories([accessory]);
      } else {
        accessory = new this.api.platformAccessory(device.deviceAlias, uuid, Categories.AIR_PURIFIER);
        accessory.context.device = device;
        const handler = await this.createNewAccessoryHandler(accessory);
        this.accessories.set(uuid, accessory);
        this.handlers.set(uuid, handler);
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      }

      discoveredUUIDs.add(accessory.UUID);
    }

    this.removeOldDevices(discoveredUUIDs);
  }

  private async createNewAccessoryHandler(accessory: PlatformAccessory<DeviceContext>): Promise<WinixPurifierAccessory> {
    const deviceOverride = this.deviceOverrides.get(accessory.context.device.deviceId);
    const log = new DeviceLogger(this.log, accessory.context.device);
    const handler = this.withoutCharacteristicWarnings(
      accessory,
      () => new WinixPurifierAccessory(this, this.config, accessory, deviceOverride, log, this.statusSource),
    );

    await handler.initialize();
    return handler;
  }

  saveAccessory(accessory: PlatformAccessory<DeviceContext>): void {
    // Homebridge warns about an update to an accessory it hasn't been given yet; registering saves it anyway.
    if (!this.accessories.has(accessory.UUID)) {
      return;
    }

    this.api.updatePlatformAccessories([accessory]);
  }

  // 🫣 suppress warning message about adding characteristics which aren't required / optional, since it isn't accurate
  withoutCharacteristicWarnings<T>(accessory: PlatformAccessory<DeviceContext>, fn: () => T): T {
    this.suppressCharacteristicWarnings(accessory);
    try {
      return fn();
    } finally {
      this.unsuppressCharacteristicWarnings(accessory);
    }
  }

  private removeOldDevices(discoveredUUIDs: Set<string>): void {
    this.accessories.forEach((accessory) => {
      // if we've seen this accessory in discovered devices, don't remove it
      if (discoveredUUIDs.has(accessory.UUID)) {
        return;
      }

      this.log.debug('Removing old accessory:', this.logName(accessory.context.device));
      this.handlers.get(accessory.UUID)?.stop();
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this.accessories.delete(accessory.UUID);
      this.handlers.delete(accessory.UUID);
    });
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.accessories.set(accessory.UUID, accessory as PlatformAccessory<DeviceContext>);
  }

  logName(device: WinixDevice): string {
    return `${device.modelName}-${device.deviceAlias}`;
  }

  private suppressCharacteristicWarnings(accessory: PlatformAccessory<DeviceContext>): void {
    this.log.debug('Suppressing characteristic warnings for %s', this.logName(accessory.context.device));
    accessory._associatedHAPAccessory.on(AccessoryEventTypes.CHARACTERISTIC_WARNING, this.doNada);
  }

  private unsuppressCharacteristicWarnings(accessory: PlatformAccessory<DeviceContext>): void {
    this.log.debug('Unsuppressing characteristic warnings for %s', this.logName(accessory.context.device));
    accessory._associatedHAPAccessory.removeListener(AccessoryEventTypes.CHARACTERISTIC_WARNING, this.doNada);
  }

  private doNada(): void {
    // do nothing
  }

  private notConfigured(): void {
    this.log.error('');
    this.log.error('');

    this.log.error('Winix Purifiers is NOT set up. ' +
      'Please link your Winix account in the Homebridge UI.');

    // Message for users migrating from a previous version of the
    // plugin which required a refresh token in the config
    if (this.config.auth && this.config.auth['refreshToken']) {
      this.log.error('The new version of this plugin (v2.1.0+) requires re-linking your Winix account.');
    }

    this.log.error('');
    this.log.error('');
  }
}
