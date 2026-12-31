import {
  Airflow, AirQuality, Brightness, ChildLock, DeviceStatus, Mode, Plasmawave, PollutionLamp, Power, UV, WinixClient,
} from 'winix-api';
import {
  Control, ControlListener, ControlLoop, Controls, ControlSettings, DEFAULT_CONTROL_SETTINGS, Purifier,
} from './control/control-loop';
import { LockedPurifier, NO_PERSISTENT_LOCK, PersistentLock } from './control/persistent-child-lock';
import { HeldPurifier, Hold, NO_HOLD } from './control/settings-hold';
import { DeviceLogger } from './logger';
import { retryAfterBlip } from './retry';

export interface DeviceState extends DeviceStatus {
  // These fields are optional in DeviceStatus (model-dependent), but the plugin
  // always initializes them with defaults, and Object.assign only overwrites keys
  // present in the API response, so they are guaranteed to be defined here.
  airQuality: AirQuality;
  plasmawave: Plasmawave;
  ambientLight: number;
}

export const COMMAND_RETRY_DELAY_MS = 1000;

export type DeviceListener = Pick<ControlListener, 'changed' | 'check'>;

export type HoldFactory = (purifier: HeldPurifier) => Hold;
export type PersistentLockFactory = (purifier: LockedPurifier) => PersistentLock;

export class Device implements Purifier {

  private state: DeviceState;
  private hasReceivedData = false;
  private assumed: Partial<Controls> = {};
  private reachable = true;
  private readonly knownAttributes: Set<string>;
  private readonly controls: ControlLoop;
  readonly hold: Hold;
  private readonly persistentLock: PersistentLock;

  constructor(
    private readonly deviceId: string,
    private readonly log: DeviceLogger,
    private readonly client: WinixClient,
    listener: DeviceListener,
    savedAttributes: string[] = [],
    settings: ControlSettings = DEFAULT_CONTROL_SETTINGS,
    createHold: HoldFactory = () => NO_HOLD,
    createPersistentLock: PersistentLockFactory = () => NO_PERSISTENT_LOCK,
  ) {
    this.knownAttributes = new Set(savedAttributes);
    this.controls = new ControlLoop(this, {
      changed: () => listener.changed(),
      check: () => listener.check(),
      settled: (refused, failed) => {
        this.hold.settled(refused);
        this.persistentLock.settled(failed);
      },
    }, log, settings);
    const current = () => this.isReachable() ? this.state : undefined;
    const busy = () => this.controls.busy();
    this.hold = createHold({ current, busy, want: changes => this.controls.want(changes) });
    this.persistentLock = createPersistentLock({
      current, busy, lock: () => this.controls.want({ childLock: ChildLock.On }),
    });
    this.state = {
      power: Power.Off,
      mode: Mode.Auto,
      airflow: Airflow.Low,
      airQuality: AirQuality.Good,
      plasmawave: Plasmawave.Off,
      ambientLight: 0,
      filterHours: 0,
      attributes: {},
    };
  }

  /** False until the purifier has reported its attributes at least once, now or in an earlier run. */
  knowsAttributes(): boolean {
    return this.knownAttributes.size > 0;
  }

  has(attribute: string): boolean {
    return this.knownAttributes.has(attribute);
  }

  getKnownAttributes(): string[] {
    return [...this.knownAttributes].sort();
  }

  hasData(): boolean {
    return this.hasReceivedData;
  }

  isReachable(): boolean {
    return this.hasReceivedData && this.reachable;
  }

  apply(status: Partial<DeviceStatus>): void {
    const attributes = { ...this.state.attributes, ...status.attributes };
    Object.assign(this.state, status, { attributes });
    // Sensor readings can arrive before the first full status.
    this.hasReceivedData ||= status.power !== undefined;
    if (this.hasReceivedData) {
      Object.keys(attributes).forEach(attribute => this.knownAttributes.add(attribute));
    }
    this.reachable = true;
    this.controls.reported(Object.keys(status));
    this.hold.reported();
    this.persistentLock.reported();
  }

  setReachable(reachable: boolean): void {
    this.reachable = reachable;
    // Back in reach says nothing new about the lock. The next report does.
    if (!reachable) {
      this.persistentLock.reported();
    }
  }

  stop(): void {
    this.controls.stop();
    this.hold.stop();
  }

  // Getters return what was asked for until the purifier reports it or the ask is given up on.

  getPower(): Power {
    return this.getState().power;
  }

  getMode(): Mode {
    return this.getState().mode;
  }

  getAirflow(): Airflow {
    return this.getState().airflow;
  }

  getAirQuality(): AirQuality {
    return this.state.airQuality;
  }

  getPlasmawave(): Plasmawave {
    return this.getState().plasmawave;
  }

  getAmbientLight(): number {
    return this.state.ambientLight;
  }

  getFilterHours(): number {
    return this.state.filterHours;
  }

  getState(): DeviceState {
    return { ...this.state, ...this.controls.wanted() };
  }

  // Setters return at once. The control loop sends the commands.

  setPower(value: Power): void {
    this.log.debug('device:setPower()', value);
    this.ask({ power: value }, value === Power.Off ? ['mode', 'airflow', 'plasmawave'] : []);
  }

  setMode(value: Mode): void {
    this.log.debug('device:setMode()', value);
    this.ask({ power: Power.On, mode: value }, value === Mode.Auto ? ['airflow'] : []);
  }

  setAirflow(value: Airflow): void {
    this.log.debug('device:setAirflow()', value);
    this.ask({ power: Power.On, mode: Mode.Manual, airflow: value });
  }

  setPlasmawave(value: Plasmawave): void {
    this.log.debug('device:setPlasmawave()', value);
    this.ask(value === Plasmawave.On ? { power: Power.On, plasmawave: value } : { plasmawave: value });
  }

  setChildLock(value: ChildLock): void {
    this.log.debug('device:setChildLock()', value);
    this.ask({ childLock: value });
  }

  setPollutionLamp(value: PollutionLamp): void {
    this.log.debug('device:setPollutionLamp()', value);
    this.ask({ pollutionLamp: value });
  }

  setUV(value: UV): void {
    this.log.debug('device:setUV()', value);
    this.ask({ uv: value });
  }

  setBrightness(value: Brightness): void {
    this.log.debug('device:setBrightness()', value);
    this.ask({ brightness: value });
  }

  private ask(changes: Partial<Controls>, drop: Control[] = []): void {
    this.hold.asked(changes);
    this.persistentLock.asked(changes);
    this.controls.want(changes, drop);
  }

  // Purifier, for the control loop

  reported(): Partial<Controls> {
    return this.hasReceivedData ? this.state : this.assumed;
  }

  async send(control: Control, value: Controls[Control]): Promise<void> {
    await retryAfterBlip(() => this.request(control, value), COMMAND_RETRY_DELAY_MS);
  }

  assume(control: Control, value: Controls[Control]): void {
    const changes = { [control]: value, ...sideEffects(control, value) };
    Object.assign(this.state, changes);
    Object.assign(this.assumed, changes);
  }

  private request(control: Control, value: Controls[Control]): Promise<unknown> {
    switch (control) {
      case 'power':
        return this.client.setPower(this.deviceId, value as Power);
      case 'mode':
        return this.client.setMode(this.deviceId, value as Mode);
      case 'airflow':
        return this.client.setAirflow(this.deviceId, value as Airflow);
      case 'plasmawave':
        return this.client.setPlasmawave(this.deviceId, value as Plasmawave);
      case 'childLock':
        return this.client.setChildLock(this.deviceId, value as ChildLock);
      case 'pollutionLamp':
        return this.client.setPollutionLamp(this.deviceId, value as PollutionLamp);
      case 'uv':
        return this.client.setUV(this.deviceId, value as UV);
      case 'brightness':
        return this.client.setBrightness(this.deviceId, value as Brightness);
    }
  }
}

// What a purifier changes on its own after a command, observed from device testing.
function sideEffects(control: Control, value: Controls[Control]): Partial<Controls> {
  if (control === 'power') {
    return value === Power.Off ? { mode: Mode.Auto, plasmawave: Plasmawave.Off } : { plasmawave: Plasmawave.On };
  }
  if (control === 'mode' && value === Mode.Auto) {
    return { airflow: Airflow.Low };
  }
  if (control === 'airflow' && value === Airflow.Sleep) {
    return { plasmawave: Plasmawave.Off };
  }
  return {};
}
