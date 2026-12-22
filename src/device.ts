import { Airflow, AirQuality, Brightness, ChildLock, DeviceStatus, Mode, Plasmawave, Power, WinixClient } from 'winix-api';
import { CommandHold } from './command-hold';
import { CommandQueue } from './command-queue';
import { DeviceLogger } from './logger';

export interface DeviceState extends DeviceStatus {
  // These fields are optional in DeviceStatus (model-dependent), but the plugin
  // always initializes them with defaults, and Object.assign only overwrites keys
  // present in the API response, so they are guaranteed to be defined here.
  airQuality: AirQuality;
  plasmawave: Plasmawave;
  ambientLight: number;
}

// The purifier drops commands that arrive too close together.
const COMMAND_GAP_MS = 1500;
// Shorter than the status sources' refresh delay, so the reading asked for after a command is never held back.
const COMMAND_SETTLE_MS = 2500;

export class Device {

  private state: DeviceState;
  private hasReceivedData = false;
  private reachable = true;
  private readonly knownAttributes: Set<string>;
  private readonly commands = new CommandHold<DeviceStatus>(COMMAND_SETTLE_MS);
  private readonly queue = new CommandQueue(COMMAND_GAP_MS);

  constructor(
    private readonly deviceId: string,
    private readonly log: DeviceLogger,
    private readonly client: WinixClient,
    savedAttributes: string[] = [],
  ) {
    this.knownAttributes = new Set(savedAttributes);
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
    Object.assign(this.state, this.commands.accept(status), { attributes });
    Object.keys(attributes).forEach(attribute => this.knownAttributes.add(attribute));
    this.hasReceivedData = true;
    this.reachable = true;
  }

  setReachable(reachable: boolean): void {
    this.reachable = reachable;
  }

  // Getters - all synchronous, return from in-memory state

  getPower(): Power {
    return this.state.power;
  }

  getMode(): Mode {
    return this.state.mode;
  }

  getAirflow(): Airflow {
    return this.state.airflow;
  }

  getAirQuality(): AirQuality {
    return this.state.airQuality;
  }

  getPlasmawave(): Plasmawave {
    return this.state.plasmawave;
  }

  getAmbientLight(): number {
    return this.state.ambientLight;
  }

  getFilterHours(): number {
    return this.state.filterHours;
  }

  getState(): DeviceState {
    return { ...this.state };
  }

  // Setters - async, queued per purifier, send commands to Winix API and update state optimistically

  setPower(value: Power): Promise<void> {
    return this.queue.run(() => this.changePower(value));
  }

  setMode(value: Mode): Promise<void> {
    return this.queue.run(() => this.changeMode(value));
  }

  setAirflow(value: Airflow): Promise<void> {
    return this.queue.run(() => this.changeAirflow(value));
  }

  setPlasmawave(value: Plasmawave): Promise<void> {
    return this.queue.run(() => this.changePlasmawave(value));
  }

  setChildLock(value: ChildLock): Promise<void> {
    this.log.debug('device:setChildLock()', value);
    return this.queue.run(() => this.command({ childLock: value }, () => this.client.setChildLock(this.deviceId, value)));
  }

  setBrightness(value: Brightness): Promise<void> {
    this.log.debug('device:setBrightness()', value);
    return this.queue.run(() => this.command({ brightness: value }, () => this.client.setBrightness(this.deviceId, value)));
  }

  // Private methods

  private async changePower(value: Power): Promise<void> {
    const initialPower = this.getPower();
    if (initialPower === value) {
      this.log.debug('device:setPower(%s)', value, '(no change)');
      return;
    }

    this.log.debug('device:setPower()', initialPower, value);
    await this.command({ power: value }, () => this.client.setPower(this.deviceId, value));

    // Side effects observed from device testing
    if (value === Power.Off) {
      this.state.mode = Mode.Auto;
      this.state.plasmawave = Plasmawave.Off;
    }
    if (value === Power.On) {
      this.state.plasmawave = Plasmawave.On;
    }
  }

  private async changeMode(value: Mode): Promise<void> {
    const turnedOn = await this.ensureOn();

    if (!turnedOn && value === this.getMode()) {
      this.log.debug('device:setMode(%s)', value, '(no change)');
      return;
    }

    this.log.debug('device:setMode(%s)', value);
    await this.command({ mode: value }, () => this.client.setMode(this.deviceId, value));

    // Side effects observed from device testing
    if (value === Mode.Auto) {
      this.state.airflow = Airflow.Low;
    }
  }

  private async changeAirflow(value: Airflow): Promise<void> {
    this.log.debug('device:setAirflow(%s)', value);
    await this.ensureOn();

    await this.hold({ airflow: value }, async () => {
      // The purifier drops an airflow command that arrives while it is still in auto
      if (this.state.mode !== Mode.Manual) {
        await this.changeMode(Mode.Manual);
      }

      await this.queue.send(() => this.client.setAirflow(this.deviceId, value));
    });

    // Side effects observed from device testing
    if (value === Airflow.Sleep) {
      this.state.plasmawave = Plasmawave.Off;
    }
  }

  private async changePlasmawave(value: Plasmawave): Promise<void> {
    this.log.debug('device:setPlasmawave()', value);
    await this.ensureOn();
    await this.command({ plasmawave: value }, () => this.client.setPlasmawave(this.deviceId, value));
  }

  private command(expected: Partial<DeviceStatus>, request: () => Promise<unknown>): Promise<void> {
    return this.hold(expected, () => this.queue.send(request));
  }

  private async hold(expected: Partial<DeviceStatus>, send: () => Promise<unknown>): Promise<void> {
    const previous = this.getState();
    const held = this.commands.begin(expected);
    Object.assign(this.state, expected);

    try {
      await send();
    } catch (e) {
      if (held.cancel()) {
        Object.keys(expected).forEach(key => Object.assign(this.state, { [key]: previous[key as keyof DeviceState] }));
      }
      throw e;
    }

    held.settle();
  }

  private async ensureOn(): Promise<boolean> {
    if (this.state.power === Power.On) {
      this.log.debug('device:ensureOn()', 'already on');
      return false;
    }

    this.log.debug('device:ensureOn()');
    await this.changePower(Power.On);
    return true;
  }
}
