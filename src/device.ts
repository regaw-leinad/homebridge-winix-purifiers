import {
  Airflow, AirQuality, Brightness, ChildLock, DeviceStatus, Mode, NoDataError, Plasmawave, Power,
  RateLimitError, UpstreamUnavailableError, WinixClient,
} from 'winix-api';
import { DeviceLogger } from './logger';
import { RequestWindow } from './request-window';

export interface DeviceState extends DeviceStatus {
  // These fields are optional in DeviceStatus (model-dependent), but the plugin
  // always initializes them with defaults, and Object.assign only overwrites keys
  // present in the API response, so they are guaranteed to be defined here.
  airQuality: AirQuality;
  plasmawave: Plasmawave;
  ambientLight: number;
}

const MAX_BACKOFF_MS = 5 * 60 * 1000;
const COMMAND_DELAY_MS = 1500;
const UNREACHABLE_THRESHOLD = 3;
// Winix blocks a device's status after about 10 requests in 10 minutes; stay under it, refreshes included.
const STATUS_WINDOW_MS = 10 * 60 * 1000;
const STATUS_REQUESTS_PER_WINDOW = 8;
// Used when Winix sends no Retry-After.
const DEFAULT_RATE_LIMIT_PAUSE_MS = 10 * 60 * 1000;
// Winix keeps a device blocked a little past its Retry-After.
const RATE_LIMIT_MARGIN_MS = 30 * 1000;
const FAILED_FETCH_RETRY_MS = 90 * 1000;

export class Device {

  private state: DeviceState;
  private hasReceivedData = false;
  private pollTimer: NodeJS.Timeout | null = null;
  private consecutiveFailures = 0;
  private rateLimitedUntil = 0;
  private readonly statusWindow = new RequestWindow(STATUS_REQUESTS_PER_WINDOW, STATUS_WINDOW_MS);
  private onUpdate: (() => void) | null = null;
  private readonly knownAttributes: Set<string>;

  constructor(
    private readonly deviceId: string,
    private readonly pollIntervalMs: number,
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
    return this.hasReceivedData && this.consecutiveFailures < UNREACHABLE_THRESHOLD;
  }

  async initialFetch(): Promise<void> {
    try {
      this.log.debug('device:initialFetch()');
      this.applyStatus(await this.fetchStatus());
      this.log.debug('device:initialFetch()', JSON.stringify(this.state));
    } catch (e: unknown) {
      if (e instanceof RateLimitError || e instanceof UpstreamUnavailableError) {
        this.log.warn(`device:initialFetch() ${e.constructor.name}, using defaults (will retry soon)`);
        return;
      }
      this.log.warn('device:initialFetch() failed, using defaults:', (e as Error).message);
    }
  }

  startPolling(onUpdate: () => void): void {
    this.onUpdate = onUpdate;
    // Stagger the first poll so devices don't all hit the API at once. If initialFetch
    // failed, the device is unreachable in HomeKit until a poll succeeds, so retry sooner.
    const delay = this.hasReceivedData
      ? Math.floor(Math.random() * this.pollIntervalMs)
      : Math.min(FAILED_FETCH_RETRY_MS, this.pollIntervalMs);
    this.schedulePoll(delay);
  }

  resetPollTimer(delayMs = 3000): void {
    this.schedulePoll(delayMs);
  }

  stopPolling(): void {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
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

  // Setters - async, send commands to Winix API and update state optimistically

  async setPower(value: Power): Promise<void> {
    const initialPower = this.getPower();
    if (initialPower === value) {
      this.log.debug('device:setPower(%s)', value, '(no change)');
      return;
    }

    this.log.debug('device:setPower()', initialPower, value);
    await this.client.setPower(this.deviceId, value);
    this.state.power = value;

    // Side effects observed from device testing
    if (value === Power.Off) {
      this.state.mode = Mode.Auto;
      this.state.plasmawave = Plasmawave.Off;
    }
    if (value === Power.On) {
      this.state.plasmawave = Plasmawave.On;
    }
  }

  async setMode(value: Mode): Promise<void> {
    const turnedOn = await this.ensureOn();

    if (!turnedOn && value === this.getMode()) {
      this.log.debug('device:setMode(%s)', value, '(no change)');
      return;
    }

    this.log.debug('device:setMode(%s)', value);
    await this.client.setMode(this.deviceId, value);
    this.state.mode = value;

    // Side effects observed from device testing
    if (value === Mode.Auto) {
      this.state.airflow = Airflow.Low;
    }
  }

  async setAirflow(value: Airflow): Promise<void> {
    this.log.debug('device:setAirflow(%s)', value);
    await this.ensureOn();

    // Device auto-switches to manual when setting airflow, but we need
    // a delay between mode change and airflow command or the airflow
    // command gets dropped by the device
    if (this.state.mode !== Mode.Manual) {
      await this.setMode(Mode.Manual);
      await new Promise(r => setTimeout(r, COMMAND_DELAY_MS));
    }

    await this.client.setAirflow(this.deviceId, value);
    this.state.airflow = value;

    // Side effects observed from device testing
    if (value === Airflow.Sleep) {
      this.state.plasmawave = Plasmawave.Off;
    }
  }

  async setPlasmawave(value: Plasmawave): Promise<void> {
    this.log.debug('device:setPlasmawave()', value);
    await this.ensureOn();
    await this.client.setPlasmawave(this.deviceId, value);
    this.state.plasmawave = value;
  }

  async setChildLock(value: ChildLock): Promise<void> {
    this.log.debug('device:setChildLock()', value);
    await this.client.setChildLock(this.deviceId, value);
    this.state.childLock = value;
  }

  async setBrightness(value: Brightness): Promise<void> {
    this.log.debug('device:setBrightness()', value);
    await this.client.setBrightness(this.deviceId, value);
    this.state.brightness = value;
  }

  // Private methods

  private applyStatus(status: DeviceStatus): void {
    Object.assign(this.state, status);
    Object.keys(status.attributes).forEach(attribute => this.knownAttributes.add(attribute));
    this.hasReceivedData = true;
    this.consecutiveFailures = 0;
  }

  private schedulePoll(delayMs: number): void {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
    }
    this.pollTimer = setTimeout(() => this.poll(), Math.max(delayMs, this.statusWaitMs()));
  }

  private async fetchStatus(): Promise<DeviceStatus> {
    const remainingMs = this.rateLimitRemainingMs();
    if (remainingMs > 0) {
      throw new RateLimitError(remainingMs);
    }

    this.statusWindow.record();
    try {
      return await this.client.getDeviceStatus(this.deviceId);
    } catch (e: unknown) {
      if (e instanceof RateLimitError) {
        this.rateLimitedUntil = Date.now() + (e.retryAfterMs ?? DEFAULT_RATE_LIMIT_PAUSE_MS) + RATE_LIMIT_MARGIN_MS;
      }
      throw e;
    }
  }

  private statusWaitMs(): number {
    return Math.max(this.rateLimitRemainingMs(), this.statusWindow.waitMs());
  }

  private rateLimitRemainingMs(): number {
    return Math.max(0, this.rateLimitedUntil - Date.now());
  }

  private async poll(): Promise<void> {
    try {
      this.log.debug('device:poll()');
      this.applyStatus(await this.fetchStatus());
      this.log.debug('device:poll()', JSON.stringify(this.state));
      this.onUpdate?.();
    } catch (e: unknown) {
      if (e instanceof RateLimitError) {
        const retryMs = Math.max(this.pollIntervalMs, this.rateLimitRemainingMs());
        this.log.warn(`device:poll() rate limited by Winix, retrying in ${Math.round(retryMs / 1000)}s`);
        this.schedulePoll(retryMs);
        return;
      }
      // Transient upstream conditions (Winix "no data", 5xx, DNS/connect failures,
      // malformed bodies). Keep last-known state and don't count toward unreachable.
      if (e instanceof NoDataError || e instanceof UpstreamUnavailableError) {
        this.log.debug(`device:poll() ${e.constructor.name}, retaining last-known state`);
        this.schedulePoll(this.pollIntervalMs);
        return;
      }
      this.consecutiveFailures++;
      const backoffMs = Math.min(
        this.pollIntervalMs * Math.pow(2, this.consecutiveFailures),
        MAX_BACKOFF_MS,
      );
      const err = e as Error;
      this.log.error(
        `device:poll() error: ${err.constructor?.name ?? 'Error'}: ${err.message} ` +
        `(retry in ${Math.round(backoffMs / 1000)}s)`,
      );
      this.schedulePoll(backoffMs);
      return;
    }
    this.schedulePoll(this.pollIntervalMs);
  }

  private async ensureOn(): Promise<boolean> {
    if (this.state.power === Power.On) {
      this.log.debug('device:ensureOn()', 'already on');
      return false;
    }

    this.log.debug('device:ensureOn()');
    await this.setPower(Power.On);
    return true;
  }
}
