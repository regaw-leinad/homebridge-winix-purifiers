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
import { RefreshRequests } from './status/refresh-requests';
import { AccountChanges } from './purifier-list/account-changes';
import { DEFAULT_MISSING_SETTINGS, isGone, missedAgain, Missing } from './purifier-list/missing-purifiers';

const DEFAULT_DEVICE_REFRESH_INTERVAL_MINUTES = 60;
const FIRST_START_RETRY_MS = 30 * 1000;
const LONGEST_START_RETRY_MS = 30 * 60 * 1000;
// The least time between refreshes asked for by something seen on the live connection.
const DEVICE_REFRESH_COOLDOWN_MS = 5 * 60 * 1000;
const CATALOG_FILE_NAME = 'model-catalog.json';
const INSTALL_ID_FILE_NAME = 'install-id';

export interface DeviceContext extends UnknownContext {
  device: WinixDevice;
  attributes?: string[];
  hold?: HoldState;
  persistentLock?: PersistentLockState;
  missing?: Missing;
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
  private readonly listRefreshes = new RefreshRequests(DEVICE_REFRESH_COOLDOWN_MS);
  private readonly changes = new AccountChanges(() => this.listRefreshes.request());
  private readonly missingSettings = DEFAULT_MISSING_SETTINGS;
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
    this.listRefreshes.serve(() => this.discoverDevices());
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
    const live = new LiveStatusSource(
      stream, this.client, liveSettings(this.config, this.log), this.log, this.changes,
    );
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

    // An empty list is more likely Winix failing than every purifier being removed.
    if (devices.length === 0) {
      this.log.error('No Winix devices found. Please add devices to your Winix account.');
      return;
    }

    const listed = devices.map(device => device.deviceId);
    const discoveredUUIDs = new Set<string>();

    for (const device of devices) {
      let accessory = this.accessoryFor(device, listed);
      this.log.debug('Found', accessory ? 'existing' : 'new', 'accessory:', this.logName(device));

      if (!accessory) {
        const uuid = this.api.hap.uuid.generate(device.deviceId);
        accessory = new this.api.platformAccessory(device.deviceAlias, uuid, Categories.AIR_PURIFIER);
        accessory.context.device = device;
        this.accessories.set(uuid, accessory);
        this.handlers.set(uuid, await this.createNewAccessoryHandler(accessory));
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
        discoveredUUIDs.add(uuid);
        continue;
      }

      const watched = this.handlers.has(accessory.UUID) && accessory.context.device.deviceId === device.deviceId;
      if (accessory.context.missing) {
        this.log.info(`${this.logName(device)} is back on the Winix account`);
        delete accessory.context.missing;
      }
      accessory.context.device = device;
      if (!watched) {
        // Cached from an earlier run, or paired again under a new device ID.
        this.handlers.get(accessory.UUID)?.stop();
        this.handlers.set(accessory.UUID, await this.createNewAccessoryHandler(accessory));
      }
      this.api.updatePlatformAccessories([accessory]);
      discoveredUUIDs.add(accessory.UUID);
    }

    this.changes.explained(listed);
    await this.keepOrRemoveMissing(discoveredUUIDs);
  }

  private accessoryFor(device: WinixDevice, listed: string[]): PlatformAccessory<DeviceContext> | undefined {
    const accessories = [...this.accessories.values()];
    // Pairing a purifier again gives it a new device ID. Its accessory is kept so HomeKit keeps its room and scenes.
    return accessories.find(accessory => accessory.context.device.deviceId === device.deviceId)
      ?? accessories.find(({ context }) => !!device.mac && context.device.mac === device.mac && !listed.includes(context.device.deviceId));
  }

  private async keepOrRemoveMissing(discoveredUUIDs: Set<string>): Promise<void> {
    const now = Date.now();
    for (const accessory of this.accessories.values()) {
      if (discoveredUUIDs.has(accessory.UUID)) {
        continue;
      }

      const name = this.logName(accessory.context.device);
      const missing = missedAgain(accessory.context.missing, now);
      if (isGone(missing, this.missingSettings, now)) {
        this.log.info(`${name} has been off the Winix account for a while, removing it`);
        this.remove(accessory);
        continue;
      }

      if (!accessory.context.missing) {
        this.log.warn(`${name} is not on the Winix account anymore. It is kept as not responding, and removed if it stays away.`);
      }
      accessory.context.missing = missing;
      this.api.updatePlatformAccessories([accessory]);
      // A purifier Winix only left out of this list keeps working. One that is gone shows as not responding.
      if (!this.handlers.has(accessory.UUID)) {
        this.handlers.set(accessory.UUID, await this.createNewAccessoryHandler(accessory));
      }
    }
  }

  private remove(accessory: PlatformAccessory<DeviceContext>): void {
    this.handlers.get(accessory.UUID)?.stop();
    this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
    this.accessories.delete(accessory.UUID);
    this.handlers.delete(accessory.UUID);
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
