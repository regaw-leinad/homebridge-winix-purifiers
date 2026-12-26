import { DeviceStatus, NoDataError, RateLimitError, UpstreamUnavailableError, WinixClient } from 'winix-api';
import { DeviceLogger } from '../logger';
import { earlyReadsPerWindow, PollingSettings } from './polling-settings';
import { RequestWindow } from './request-window';
import { StatusListener } from './status-source';

export class DevicePoller {

  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private hasData = false;
  private consecutiveFailures = 0;
  private rateLimitedUntil = 0;
  private readonly statusWindow: RequestWindow;
  private readonly earlyReads: RequestWindow;
  private earlyReadPending = false;

  constructor(
    private readonly deviceId: string,
    private readonly client: WinixClient,
    private readonly settings: PollingSettings,
    private readonly listener: StatusListener,
    private readonly log: DeviceLogger,
  ) {
    this.statusWindow = new RequestWindow(settings.requestsPerWindow, settings.windowMs);
    this.earlyReads = new RequestWindow(earlyReadsPerWindow(settings), settings.windowMs);
  }

  async initialFetch(): Promise<void> {
    try {
      this.log.debug('poller:initialFetch()');
      await this.fetch();
    } catch (e: unknown) {
      if (e instanceof RateLimitError || e instanceof UpstreamUnavailableError) {
        this.log.warn(`poller:initialFetch() ${e.constructor.name}, using defaults (will retry soon)`);
        return;
      }
      this.log.warn('poller:initialFetch() failed, using defaults:', (e as Error).message);
    }
  }

  start(): void {
    // Stagger the first poll so devices don't all hit the API at once. If initialFetch
    // failed, the device is unreachable in HomeKit until a poll succeeds, so retry sooner.
    const delay = this.hasData
      ? Math.floor(Math.random() * this.settings.intervalMs)
      : Math.min(this.settings.failedFetchRetryMs, this.settings.intervalMs);
    this.schedule(delay);
  }

  /** Without room for an early read, the next regular poll stands. */
  refresh(): void {
    if (this.earlyReadPending || this.rateLimitRemainingMs() > 0 || this.earlyReads.waitMs() > 0) {
      return;
    }
    this.earlyReads.record();
    this.earlyReadPending = true;
    this.schedule(this.settings.refreshDelayMs);
  }

  stop(): void {
    this.stopped = true;
    this.clearTimer();
  }

  private schedule(delayMs: number): void {
    this.clearTimer();
    if (this.stopped) {
      return;
    }
    this.timer = setTimeout(() => this.poll(), Math.max(delayMs, this.statusWaitMs()));
  }

  private clearTimer(): void {
    if (!this.timer) {
      return;
    }
    clearTimeout(this.timer);
    this.timer = null;
  }

  private async fetch(): Promise<void> {
    const status = await this.fetchStatus();
    this.hasData = true;
    this.consecutiveFailures = 0;
    this.listener.status(status);
    this.log.debug('poller:fetch()', JSON.stringify(status));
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
        const pauseMs = e.retryAfterMs ?? this.settings.rateLimitPauseMs;
        this.rateLimitedUntil = Date.now() + pauseMs + this.settings.rateLimitMarginMs;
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
    this.earlyReadPending = false;
    try {
      this.log.debug('poller:poll()');
      await this.fetch();
    } catch (e: unknown) {
      this.schedule(this.retryDelayMs(e));
      return;
    }
    // A read asked for while this one was in flight still gets its turn.
    this.schedule(this.earlyReadPending ? this.settings.refreshDelayMs : this.settings.intervalMs);
  }

  private retryDelayMs(e: unknown): number {
    const { intervalMs } = this.settings;
    if (e instanceof RateLimitError) {
      const retryMs = Math.max(intervalMs, this.rateLimitRemainingMs());
      this.log.warn(`poller:poll() rate limited by Winix, retrying in ${Math.round(retryMs / 1000)}s`);
      return retryMs;
    }
    // Transient upstream conditions (Winix "no data", 5xx, DNS/connect failures,
    // malformed bodies). Keep last-known state and don't count toward unreachable.
    if (e instanceof NoDataError || e instanceof UpstreamUnavailableError) {
      this.log.debug(`poller:poll() ${e.constructor.name}, retaining last-known state`);
      return intervalMs;
    }

    this.consecutiveFailures++;
    if (this.consecutiveFailures >= this.settings.unreachableAfterFailures) {
      this.listener.reachable(false);
    }
    const backoffMs = Math.min(intervalMs * Math.pow(2, this.consecutiveFailures), this.settings.maxBackoffMs);
    const err = e as Error;
    this.log.error(
      `poller:poll() error: ${err.constructor?.name ?? 'Error'}: ${err.message} ` +
      `(retry in ${Math.round(backoffMs / 1000)}s)`,
    );
    return backoffMs;
  }
}
