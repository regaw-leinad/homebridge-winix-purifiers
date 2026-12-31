import { CharacteristicValue, HAPStatus, PlatformAccessory, Service, WithUUID } from 'homebridge';
import {
  Airflow, Attribute, Brightness, ChildLock, DeviceStatus, Mode, Plasmawave, PollutionLamp, Power, UV,
} from 'winix-api';
import { airQualityLevel, AirQualityLevel, pm10Density } from './air-quality';
import { DeviceContext, WinixPurifierPlatform } from './platform';
import { DeviceOverride, WinixPlatformConfig } from './config';
import { CharacteristicManager } from './characteristic';
import { DeviceLogger } from './logger';
import { Device } from './device';
import {
  LockedPurifier, NO_PERSISTENT_LOCK, PersistentChildLock, PersistentLock, PersistentLockState,
} from './control/persistent-child-lock';
import { SettingsHold } from './control/settings-hold';
import { debounce } from './debounce';
import { fanSpeeds, FanSpeeds } from './fan-speeds';
import { StatusSource } from './status/status-source';

const DEFAULT_FILTER_LIFE_MONTHS = 9;
// How the Winix app turns a filter period in months into hours.
const FILTER_HOURS_PER_MONTH = 30 * 24;
const DEFAULT_FILTER_LIFE_REPLACEMENT_PERCENTAGE = 10;
const MIN_AMBIENT_LIGHT = 0.0001;
// HomeKit sends On and Brightness as separate writes when a light is turned on with the slider.
const DISPLAY_LIGHT_BATCH_MS = 250;

export class WinixPurifierAccessory {

  private readonly ServiceType = this.platform.Service;
  private readonly Characteristic = this.platform.Characteristic;

  readonly device: Device;
  private readonly deviceId: string;
  private readonly servicesInUse: Set<Service>;
  private readonly characteristics: CharacteristicManager;

  private readonly purifier: Service;
  private readonly purifierInfo: Service;
  private airQuality?: Service;
  private plasmawave?: Service;
  private ambientLight?: Service;
  private displayLight?: Service;
  private childLock?: Service;
  private pollutionLamp?: Service;
  private uv?: Service;
  private autoSwitch?: Service;
  private sleepSwitch?: Service;
  private virtualChildLock?: Service;

  private pendingDisplayLight: { on?: boolean; brightness?: number } = {};
  private lastDisplayBrightness = Brightness.High;
  private readonly applyDisplayLightSoon = debounce<void>(
    () => this.applyDisplayLight(), DISPLAY_LIGHT_BATCH_MS, e => this.onDisplayLightError(e),
  );

  constructor(
    private readonly platform: WinixPurifierPlatform,
    private readonly config: WinixPlatformConfig,
    private readonly accessory: PlatformAccessory<DeviceContext>,
    readonly override: DeviceOverride | undefined,
    private readonly log: DeviceLogger,
    private readonly source: StatusSource,
  ) {
    const { deviceId, deviceAlias } = accessory.context.device;

    this.deviceId = deviceId;
    this.device = new Device(deviceId, this.log, this.platform.client, {
      changed: () => this.sendHomekitUpdate(),
      check: () => this.source.refresh(deviceId),
    }, accessory.context.attributes, undefined, purifier => new SettingsHold(purifier, {
      load: () => accessory.context.hold,
      save: hold => {
        accessory.context.hold = hold;
        this.platform.saveAccessory(accessory);
      },
    }, this.log), purifier => this.createPersistentLock(purifier));
    this.servicesInUse = new Set<Service>();

    const deviceSerial = override?.serialNumber ?? 'WNXAI00000000';
    const deviceName = override?.nameDevice ?? deviceAlias;

    const characteristics = this.characteristics = new CharacteristicManager(platform, log);

    // Create services
    this.purifier = accessory.getService(this.ServiceType.AirPurifier) ||
      accessory.addService(this.ServiceType.AirPurifier);
    this.servicesInUse.add(this.purifier);
    characteristics.set(this.purifier, this.Characteristic.Name, deviceName);
    characteristics.set(this.purifier, this.Characteristic.ConfiguredName, deviceName);
    characteristics.get(this.purifier, this.Characteristic.Active)
      .onGet(this.getActiveState.bind(this))
      .onSet(this.setActiveState.bind(this));
    characteristics.get(this.purifier, this.Characteristic.CurrentAirPurifierState)
      .onGet(this.getCurrentState.bind(this));
    characteristics.get(this.purifier, this.Characteristic.TargetAirPurifierState)
      .onGet(this.getTargetState.bind(this))
      .onSet(this.setTargetState.bind(this));
    characteristics.get(this.purifier, this.Characteristic.RotationSpeed)
      .onGet(this.getRotationSpeed.bind(this))
      .onSet(this.setRotationSpeed.bind(this));
    characteristics.get(this.purifier, this.Characteristic.FilterLifeLevel)
      .onGet(this.getFilterLifeLevel.bind(this));
    characteristics.get(this.purifier, this.Characteristic.FilterChangeIndication)
      .onGet(this.getFilterChangeIndication.bind(this));

    this.purifierInfo = accessory.getService(this.ServiceType.AccessoryInformation) ||
      accessory.addService(this.ServiceType.AccessoryInformation);
    this.servicesInUse.add(this.purifierInfo);
    characteristics.set(this.purifierInfo, this.Characteristic.Name, deviceName);
    characteristics.set(this.purifierInfo, this.Characteristic.ConfiguredName, deviceName);
    characteristics.set(this.purifierInfo, this.Characteristic.Manufacturer, 'Winix');
    characteristics.set(this.purifierInfo, this.Characteristic.SerialNumber, deviceSerial);
    characteristics.get(this.purifierInfo, this.Characteristic.FirmwareRevision)
      .onGet(() => accessory.context.device.mcuVer);
    characteristics.get(this.purifierInfo, this.Characteristic.Model)
      .onGet(() => accessory.context.device.modelName);

    this.syncServices();
  }

  async initialize(): Promise<void> {
    await this.source.watch(this.deviceId, {
      status: status => this.onStatus(status),
      reachable: reachable => this.device.setReachable(reachable),
    }, this.log);
  }

  stop(): void {
    this.device.stop();
    this.source.unwatch(this.deviceId);
  }

  private onStatus(status: Partial<DeviceStatus>): void {
    this.device.apply(status);
    this.onDeviceUpdate();
  }

  private onDeviceUpdate(): void {
    this.rememberAttributes();
    this.sendHomekitUpdate();
  }

  /**
   * Save the attributes the purifier reports, so its tiles are known at the next start even if Winix isn't answering.
   */
  private rememberAttributes(): void {
    const attributes = this.device.getKnownAttributes();
    if (attributes.length === (this.accessory.context.attributes ?? []).length) {
      return;
    }

    this.log.debug('accessory:rememberAttributes()', attributes.join(','));
    this.accessory.context.attributes = attributes;
    this.platform.saveAccessory(this.accessory);
    this.platform.withoutCharacteristicWarnings(this.accessory, () => this.syncServices());
  }

  /**
   * Create the services this purifier supports and the config asks for, and remove the rest.
   */
  private syncServices(): void {
    const { config, override, characteristics } = this;
    // Until the purifier has reported its attributes, keep the tiles that don't depend on detection.
    const attributesKnown = this.device.knowsAttributes();
    const reports = (...attributes: Attribute[]) => !attributesKnown || attributes.some(a => this.device.has(a));

    this.servicesInUse.clear();
    this.servicesInUse.add(this.purifier);
    this.servicesInUse.add(this.purifierInfo);

    this.airQuality = this.syncService(
      !!config.exposeAirQuality && reports(Attribute.AirQuality, Attribute.AQI),
      this.ServiceType.AirQualitySensor, 'air-quality-sensor', override?.nameAirQualitySensor ?? 'Air Quality',
      service => {
        characteristics.get(service, this.Characteristic.AirQuality)
          .onGet(this.getAirQuality.bind(this));
        if (this.device.has(Attribute.PM25)) {
          characteristics.get(service, this.Characteristic.PM2_5Density)
            .onGet(this.getPM25.bind(this));
        }
        if (this.measuresPM10()) {
          characteristics.get(service, this.Characteristic.PM10Density)
            .onGet(this.getPM10.bind(this));
        }
      },
    );

    this.plasmawave = this.syncService(
      !!config.exposePlasmawave && reports(Attribute.Plasmawave),
      this.ServiceType.Switch, 'switch-plasmawave', override?.namePlasmawaveSwitch ?? 'PlasmaWave',
      service => characteristics.get(service, this.Characteristic.On)
        .onGet(this.getPlasmawave.bind(this))
        .onSet(this.setPlasmawave.bind(this)),
    );

    this.ambientLight = this.syncService(
      !!config.exposeAmbientLight && reports(Attribute.AmbientLight),
      this.ServiceType.LightSensor, 'light-sensor-ambient', override?.nameAmbientLightSensor ?? 'Ambient Light',
      service => characteristics.get(service, this.Characteristic.CurrentAmbientLightLevel)
        .onGet(this.getAmbientLight.bind(this)),
    );

    this.displayLight = this.syncService(
      !!config.exposeDisplayLight && this.device.has(Attribute.Brightness),
      this.ServiceType.Lightbulb, 'light-display', override?.nameDisplayLight ?? 'Display Light',
      service => {
        characteristics.get(service, this.Characteristic.On)
          .onGet(this.getDisplayLightOn.bind(this))
          .onSet(this.setDisplayLightOn.bind(this));
        characteristics.get(service, this.Characteristic.Brightness)
          .onGet(this.getDisplayLightBrightness.bind(this))
          .onSet(this.setDisplayLightBrightness.bind(this));
      },
    );

    // A switch, since the Home app doesn't show the purifier's own LockPhysicalControls.
    this.childLock = this.syncService(
      !!config.exposeChildLock && this.device.has(Attribute.ChildLock),
      this.ServiceType.Switch, 'switch-child-lock', override?.nameChildLock ?? 'Child Lock',
      service => characteristics.get(service, this.Characteristic.On)
        .onGet(this.getChildLock.bind(this))
        .onSet(this.setChildLock.bind(this)),
    );

    // Only where the purifier has no child lock of its own: that one stops the press.
    this.virtualChildLock = this.syncService(
      !!config.exposeVirtualChildLock && attributesKnown && !this.device.has(Attribute.ChildLock),
      this.ServiceType.Switch, 'switch-virtual-child-lock', override?.nameVirtualChildLock ?? 'Virtual Child Lock',
      service => characteristics.get(service, this.Characteristic.On)
        .onGet(this.getVirtualChildLock.bind(this))
        .onSet(this.setVirtualChildLock.bind(this)),
    );
    // Without its switch there would be no way to turn it off.
    const mayGetSwitchLater = !!config.exposeVirtualChildLock && !attributesKnown;
    if (!this.virtualChildLock && !mayGetSwitchLater && this.device.hold.isOn()) {
      this.device.hold.turnOff();
    }

    this.pollutionLamp = this.syncService(
      !!config.exposePollutionLamp && this.device.has(Attribute.PollutionLamp),
      this.ServiceType.Switch, 'switch-pollution-lamp', override?.namePollutionLamp ?? 'Pollution Lamp',
      service => characteristics.get(service, this.Characteristic.On)
        .onGet(this.getPollutionLamp.bind(this))
        .onSet(this.setPollutionLamp.bind(this)),
    );

    this.uv = this.syncService(
      !!config.exposeUV && this.device.has(Attribute.UV),
      this.ServiceType.Switch, 'switch-uv', override?.nameUV ?? 'UV',
      service => characteristics.get(service, this.Characteristic.On)
        .onGet(this.getUV.bind(this))
        .onSet(this.setUV.bind(this)),
    );

    this.autoSwitch = this.syncService(
      !!config.exposeAutoSwitch,
      this.ServiceType.Switch, 'switch-auto', override?.nameAutoSwitch ?? 'Auto Mode',
      service => characteristics.get(service, this.Characteristic.On)
        .onGet(this.getAutoSwitchState.bind(this))
        .onSet(this.setAutoSwitchState.bind(this)),
    );

    this.sleepSwitch = this.syncService(
      !!config.exposeSleepSwitch && this.fanSpeeds.hasSleep,
      this.ServiceType.Switch, 'switch-sleep', override?.nameSleepSwitch ?? 'Sleep',
      service => characteristics.get(service, this.Characteristic.On)
        .onGet(this.getSleepSwitchState.bind(this))
        .onSet(this.setSleepSwitchState.bind(this)),
    );

    this.pruneUnusedServices();
  }

  private syncService(
    wanted: boolean,
    type: WithUUID<typeof Service>,
    subtype: string,
    name: string,
    configure: (service: Service) => void,
  ): Service | undefined {
    if (!wanted) {
      return undefined;
    }

    const service = this.accessory.getServiceById(type, subtype) || this.accessory.addService(type, name, subtype);
    this.servicesInUse.add(service);
    this.characteristics.set(service, this.Characteristic.Name, name);
    this.characteristics.set(service, this.Characteristic.ConfiguredName, name);
    configure(service);
    return service;
  }

  /**
   * Prune any services that are no longer in use.
   * A service would be pruned if one is initially added,
   * but then later removed from the config
   */
  private pruneUnusedServices(): void {
    this.accessory.services.forEach((service) => {
      if (this.servicesInUse.has(service)) {
        return;
      }

      this.log.debug('pruning unused service:', service.displayName);
      this.accessory.removeService(service);
    });
  }

  // Get handlers - all synchronous, return from in-memory state
  // If the device has never been reachable, throw so HomeKit shows "No Response"

  private ensureReachable(): void {
    if (!this.device.isReachable()) {
      throw new this.platform.HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
  }

  getActiveState(): CharacteristicValue {
    this.ensureReachable();
    const power = this.device.getPower();
    this.log.debug('accessory:getActiveState()', power);
    return this.toActiveState(power);
  }

  async setActiveState(state: CharacteristicValue) {
    const power: Power = state === this.Characteristic.Active.ACTIVE ? Power.On : Power.Off;
    this.log.debug(`accessory:setActiveState(${state})`, power);
    this.device.setPower(power);
  }

  getCurrentState(): CharacteristicValue {
    this.ensureReachable();
    const power = this.device.getPower();
    this.log.debug('accessory:getCurrentState()', power);
    return this.toCurrentState(power);
  }

  getTargetState(): CharacteristicValue {
    this.ensureReachable();
    const mode = this.device.getMode();
    this.log.debug('accessory:getTargetState()', mode);
    return this.toTargetState(mode);
  }

  async setTargetState(state: CharacteristicValue): Promise<void> {
    const newMode: Mode = state === this.Characteristic.TargetAirPurifierState.AUTO ? Mode.Auto : Mode.Manual;
    this.log.debug(`accessory:setTargetState(${state})`, newMode);
    this.device.setMode(newMode);
  }

  getRotationSpeed(): CharacteristicValue {
    this.ensureReachable();
    const power = this.device.getPower();
    if (power === Power.Off) {
      this.log.debug('accessory:getRotationSpeed()', 'off');
      return 0;
    }
    const airflow = this.device.getAirflow();
    this.log.debug('accessory:getRotationSpeed()', airflow);
    return this.toRotationSpeed(airflow);
  }

  async setRotationSpeed(state: CharacteristicValue): Promise<void> {
    const airflow: Airflow | null = this.toAirflow(state);
    this.log.debug(`accessory:setRotationSpeed(${state}):`, airflow);

    // Don't set the airflow if it's null. this means state was 0 - this is a power-off signal
    if (!airflow) {
      return;
    }

    this.device.setAirflow(airflow);
  }

  getAirQuality(): CharacteristicValue {
    this.ensureReachable();
    const airQuality = this.currentAirQuality();
    this.log.debug('accessory:getAirQuality():', airQuality);
    return this.toAirQuality(airQuality);
  }

  private currentAirQuality(): AirQualityLevel | undefined {
    const aqiValues = this.platform.catalog.values(this.accessory.context.device.modelId, Attribute.AQI);
    return airQualityLevel(this.device.getState(), aqiValues);
  }

  getPM25(): CharacteristicValue {
    this.ensureReachable();
    return this.device.getState().pm25 ?? 0;
  }

  getPM10(): CharacteristicValue {
    this.ensureReachable();
    return this.currentPM10() ?? 0;
  }

  private currentPM10(): number | undefined {
    return pm10Density(this.device.getState().attributes[Attribute.PM10]);
  }

  // Before the purifier has answered, Winix's catalog says whether the model sends a measurement.
  private measuresPM10(): boolean {
    if (!this.device.has(Attribute.PM10)) {
      return false;
    }
    const reported = this.device.getState().attributes[Attribute.PM10];
    const sample = reported ?? this.platform.catalog.values(this.accessory.context.device.modelId, Attribute.PM10)?.[0];
    return pm10Density(sample) !== undefined;
  }

  getPollutionLamp(): CharacteristicValue {
    this.ensureReachable();
    return this.device.getState().pollutionLamp === PollutionLamp.On;
  }

  async setPollutionLamp(state: CharacteristicValue): Promise<void> {
    const pollutionLamp = state ? PollutionLamp.On : PollutionLamp.Off;
    this.log.debug(`accessory:setPollutionLamp(${state})`, pollutionLamp);
    this.device.setPollutionLamp(pollutionLamp);
  }

  getUV(): CharacteristicValue {
    this.ensureReachable();
    return this.device.getState().uv === UV.On;
  }

  async setUV(state: CharacteristicValue): Promise<void> {
    const uv = state ? UV.On : UV.Off;
    this.log.debug(`accessory:setUV(${state})`, uv);
    this.device.setUV(uv);
  }

  getChildLock(): CharacteristicValue {
    this.ensureReachable();
    return this.device.getState().childLock === ChildLock.On;
  }

  async setChildLock(state: CharacteristicValue): Promise<void> {
    const childLock = state ? ChildLock.On : ChildLock.Off;
    this.log.debug(`accessory:setChildLock(${state})`, childLock);
    this.device.setChildLock(childLock);
  }

  private createPersistentLock(purifier: LockedPurifier): PersistentLock {
    const { accessory } = this;
    const save = (state: PersistentLockState | undefined) => {
      accessory.context.persistentLock = state;
      this.platform.saveAccessory(accessory);
    };
    if (!this.config.persistentChildLock) {
      if (accessory.context.persistentLock) {
        save(undefined);
      }
      return NO_PERSISTENT_LOCK;
    }
    return new PersistentChildLock(purifier, { load: () => accessory.context.persistentLock, save }, this.log);
  }

  getVirtualChildLock(): CharacteristicValue {
    return this.device.hold.isOn();
  }

  async setVirtualChildLock(state: CharacteristicValue): Promise<void> {
    this.log.debug(`accessory:setVirtualChildLock(${state})`);
    if (state) {
      this.device.hold.turnOn();
      return;
    }
    this.device.hold.turnOff();
  }

  getDisplayLightOn(): CharacteristicValue {
    this.ensureReachable();
    return this.isDisplayLightOn(this.device.getState());
  }

  getDisplayLightBrightness(): CharacteristicValue {
    this.ensureReachable();
    return this.toDisplayLightBrightness(this.device.getState().brightness);
  }

  // Not awaited, like rotation speed: the two writes are merged into one command first.
  async setDisplayLightOn(state: CharacteristicValue): Promise<void> {
    this.pendingDisplayLight.on = !!state;
    await this.applyDisplayLightSoon();
  }

  async setDisplayLightBrightness(state: CharacteristicValue): Promise<void> {
    this.pendingDisplayLight.brightness = state as number;
    await this.applyDisplayLightSoon();
  }

  private async applyDisplayLight(): Promise<void> {
    const { on, brightness } = this.pendingDisplayLight;
    this.pendingDisplayLight = {};
    const current = this.device.getState();
    const target = this.toBrightness(on, brightness, current.brightness);
    this.log.debug(`accessory:applyDisplayLight(on=${on}, brightness=${brightness})`, target);

    // The display is dark while the purifier is off, and a light must never turn the purifier on.
    if (current.power === Power.On && target !== current.brightness) {
      this.device.setBrightness(target);
    }
    this.sendHomekitUpdate();
  }

  private onDisplayLightError(e: unknown): void {
    this.log.error('error setting display light:', e instanceof Error ? e.message : String(e));
    this.sendHomekitUpdate();
  }

  getPlasmawave(): CharacteristicValue {
    this.ensureReachable();
    const plasmawave = this.device.getPlasmawave();
    this.log.debug('accessory:getPlasmawave():', plasmawave);
    return this.toSwitch(plasmawave);
  }

  async setPlasmawave(state: CharacteristicValue): Promise<void> {
    const plasmawave: Plasmawave = this.toPlasmawave(state);
    this.log.debug(`accessory:setPlasmawave(${state}):`, plasmawave);
    if (this.turnsOffWhileOff(state)) {
      return;
    }
    this.device.setPlasmawave(plasmawave);
  }

  getAmbientLight(): CharacteristicValue {
    this.ensureReachable();
    const ambientLight = this.device.getAmbientLight();
    const fixedAmbientLight = this.toAmbientLight(ambientLight);
    this.log.debug('accessory:getAmbientLight():', 'measured:', ambientLight, 'fixed:', fixedAmbientLight);
    return fixedAmbientLight;
  }

  getAutoSwitchState(): CharacteristicValue {
    this.ensureReachable();
    const power = this.device.getPower();
    if (power === Power.Off) {
      this.log.debug('accessory:getAutoSwitchState()', 'off');
      return false;
    }
    const targetState = this.getTargetState();
    const result = targetState === this.Characteristic.TargetAirPurifierState.AUTO;
    this.log.debug('accessory:getAutoSwitchState()', 'target', targetState, 'result', result);
    return result;
  }

  async setAutoSwitchState(state: CharacteristicValue): Promise<void> {
    const proxyState: CharacteristicValue = state ?
      this.Characteristic.TargetAirPurifierState.AUTO :
      this.Characteristic.TargetAirPurifierState.MANUAL;

    this.log.debug(`accessory:setAutoSwitchState(${state})`, proxyState);
    if (this.turnsOffWhileOff(state)) {
      return;
    }
    return await this.setTargetState(proxyState);
  }

  getSleepSwitchState(): CharacteristicValue {
    this.ensureReachable();
    const power = this.device.getPower();
    if (power === Power.Off) {
      this.log.debug('accessory:getSleepSwitchState()', 'off');
      return false;
    }
    const airflow = this.device.getAirflow();
    const isInSleep = airflow === Airflow.Sleep;
    this.log.debug('accessory:getSleepSwitchState()', isInSleep);
    return isInSleep;
  }

  async setSleepSwitchState(state: CharacteristicValue): Promise<void> {
    const airflow: Airflow = state ? Airflow.Sleep : Airflow.Low;
    this.log.debug(`accessory:setSleepSwitchState(${state})`, airflow);
    if (this.turnsOffWhileOff(state)) {
      return;
    }
    this.device.setAirflow(airflow);
  }

  // An off purifier has nothing to turn off, and leaving Auto or Sleep sets a mode or speed that would turn it on.
  private turnsOffWhileOff(switchState: CharacteristicValue): boolean {
    return !switchState && this.device.getPower() === Power.Off;
  }

  getFilterLifeLevel(): CharacteristicValue {
    this.ensureReachable();
    const currentFilterHours = this.device.getFilterHours();

    if (currentFilterHours <= 0) {
      this.log.debug('accessory:getFilterLifeLevel(): currentFilterHours is not a positive number:', currentFilterHours);
      return 100;
    }

    const maxFilterHours = this.maxFilterHours();
    const remainingLife = Math.max(maxFilterHours - currentFilterHours, 0);
    const remainingPercentage = Math.round((remainingLife / maxFilterHours) * 100);
    this.log.debug('accessory:getFilterLifeLevel()', remainingPercentage);

    return remainingPercentage;
  }

  // Same as the Winix app: the model's filter period, or a shorter one set in the app.
  private maxFilterHours(): number {
    const { modelFilterMaxPeriod, userFilterMaxPeriod } = this.accessory.context.device;
    const modelMonths = parseInt(modelFilterMaxPeriod ?? '', 10) || DEFAULT_FILTER_LIFE_MONTHS;
    const userMonths = parseInt(userFilterMaxPeriod ?? '', 10) || modelMonths;
    return Math.min(userMonths, modelMonths) * FILTER_HOURS_PER_MONTH;
  }

  getFilterChangeIndication(): CharacteristicValue {
    this.ensureReachable();
    const filterLife = this.getFilterLifeLevel() as number;
    const replacementPercentage = this.config.filterReplacementIndicatorPercentage ?? DEFAULT_FILTER_LIFE_REPLACEMENT_PERCENTAGE;
    const shouldReplaceFilter = filterLife <= replacementPercentage ?
      this.Characteristic.FilterChangeIndication.CHANGE_FILTER :
      this.Characteristic.FilterChangeIndication.FILTER_OK;

    this.log.debug(
      'accessory:getFilterChangeIndication() filterLife:', filterLife,
      'replacementPercentage:', replacementPercentage,
      'shouldReplaceFilter:', shouldReplaceFilter,
    );

    return shouldReplaceFilter;
  }

  /**
   * Send an update to Homekit with the latest device status.
   */
  private sendHomekitUpdate(): void {
    this.log.debug('accessory:sendHomekitUpdate()');

    if (!this.device.isReachable()) {
      this.log.debug('accessory:sendHomekitUpdate(): skipping, device not reachable');
      return;
    }

    const state = this.device.getState();
    const { power, mode, airflow, plasmawave, ambientLight } = state;

    if (state.brightness !== undefined && state.brightness !== Brightness.Off) {
      this.lastDisplayBrightness = state.brightness;
    }

    this.purifier.updateCharacteristic(this.Characteristic.Active, this.toActiveState(power));
    this.purifier.updateCharacteristic(this.Characteristic.CurrentAirPurifierState, this.toCurrentState(power));
    this.purifier.updateCharacteristic(this.Characteristic.TargetAirPurifierState, this.toTargetState(mode));
    this.purifier.updateCharacteristic(this.Characteristic.RotationSpeed, power === Power.Off ? 0 : this.toRotationSpeed(airflow));

    if (this.childLock !== undefined) {
      this.childLock.updateCharacteristic(this.Characteristic.On, state.childLock === ChildLock.On);
    }

    if (this.airQuality !== undefined) {
      this.airQuality.updateCharacteristic(this.Characteristic.AirQuality, this.toAirQuality(this.currentAirQuality()));
      if (state.pm25 !== undefined) {
        this.airQuality.updateCharacteristic(this.Characteristic.PM2_5Density, state.pm25);
      }
      const pm10 = this.currentPM10();
      if (pm10 !== undefined) {
        this.airQuality.updateCharacteristic(this.Characteristic.PM10Density, pm10);
      }
    }

    if (this.virtualChildLock !== undefined) {
      this.virtualChildLock.updateCharacteristic(this.Characteristic.On, this.device.hold.isOn());
    }

    if (this.pollutionLamp !== undefined) {
      this.pollutionLamp.updateCharacteristic(this.Characteristic.On, state.pollutionLamp === PollutionLamp.On);
    }

    if (this.uv !== undefined) {
      this.uv.updateCharacteristic(this.Characteristic.On, state.uv === UV.On);
    }

    if (this.displayLight !== undefined) {
      this.displayLight.updateCharacteristic(this.Characteristic.On, this.isDisplayLightOn(state));
      this.displayLight.updateCharacteristic(this.Characteristic.Brightness, this.toDisplayLightBrightness(state.brightness));
    }

    if (this.plasmawave !== undefined) {
      this.plasmawave?.updateCharacteristic(this.Characteristic.On, this.toSwitch(plasmawave));
    }

    if (this.ambientLight !== undefined) {
      this.ambientLight?.updateCharacteristic(this.Characteristic.CurrentAmbientLightLevel, this.toAmbientLight(ambientLight));
    }

    if (this.autoSwitch !== undefined) {
      this.autoSwitch?.updateCharacteristic(
        this.Characteristic.On,
        power === Power.On && this.toTargetState(mode) === this.Characteristic.TargetAirPurifierState.AUTO,
      );
    }

    if (this.sleepSwitch !== undefined) {
      this.sleepSwitch?.updateCharacteristic(
        this.Characteristic.On,
        power === Power.On && airflow === Airflow.Sleep,
      );
    }
  }

  private toActiveState(power: Power): CharacteristicValue {
    switch (power) {
      case Power.On:
        return this.Characteristic.Active.ACTIVE;
      case Power.Off:
        return this.Characteristic.Active.INACTIVE;
    }
  }

  private toCurrentState(power: Power): CharacteristicValue {
    switch (power) {
      case Power.On:
        return this.Characteristic.CurrentAirPurifierState.PURIFYING_AIR;
      case Power.Off:
        return this.Characteristic.CurrentAirPurifierState.INACTIVE;
    }
  }

  private toTargetState(mode: Mode): CharacteristicValue {
    switch (mode) {
      case Mode.Auto:
        return this.Characteristic.TargetAirPurifierState.AUTO;
      case Mode.Manual:
        return this.Characteristic.TargetAirPurifierState.MANUAL;
    }
  }

  private get fanSpeeds(): FanSpeeds {
    return fanSpeeds(this.platform.catalog.values(this.accessory.context.device.modelId, Attribute.Airflow));
  }

  private toRotationSpeed(airflow: Airflow): CharacteristicValue {
    return this.fanSpeeds.rotationSpeed(airflow);
  }

  private toAirflow(state: CharacteristicValue): Airflow | null {
    // Don't return any airflow if the state is explicitly 0, this is a power-off signal
    if (state as number === 0) {
      return null;
    }
    return this.fanSpeeds.airflow(state as number);
  }

  private toAirQuality(airQuality: AirQualityLevel | undefined): CharacteristicValue {
    switch (airQuality) {
      case AirQualityLevel.Good:
        return this.Characteristic.AirQuality.GOOD;
      case AirQualityLevel.Fair:
        return this.Characteristic.AirQuality.FAIR;
      case AirQualityLevel.Inferior:
        return this.Characteristic.AirQuality.INFERIOR;
      case AirQualityLevel.Poor:
        return this.Characteristic.AirQuality.POOR;
      default:
        return this.Characteristic.AirQuality.UNKNOWN;
    }
  }

  private isDisplayLightOn({ power, brightness }: { power: Power; brightness?: Brightness }): boolean {
    return power === Power.On && brightness !== undefined && brightness !== Brightness.Off;
  }

  // HomeKit lights keep their brightness while off.
  private toDisplayLightBrightness(brightness: Brightness | undefined): CharacteristicValue {
    const level = brightness === undefined || brightness === Brightness.Off ? this.lastDisplayBrightness : brightness;
    return Number(level);
  }

  private toBrightness(on: boolean | undefined, percent: number | undefined, current: Brightness | undefined): Brightness {
    if (on === false || percent === 0) {
      return Brightness.Off;
    }
    if (percent === undefined) {
      return current === undefined || current === Brightness.Off ? this.lastDisplayBrightness : current;
    }
    if (percent <= 50) {
      return Brightness.Low;
    }
    return percent < 85 ? Brightness.Medium : Brightness.High;
  }

  private toSwitch(plasmawave: Plasmawave): CharacteristicValue {
    return plasmawave === Plasmawave.On;
  }

  private toPlasmawave(state: CharacteristicValue): Plasmawave {
    return state ? Plasmawave.On : Plasmawave.Off;
  }

  private toAmbientLight(ambientLight: number) {
    return Math.max(ambientLight, MIN_AMBIENT_LIGHT);
  }
}
