import { parseStatusAttributes, RateLimitError, WinixEvent, WinixEventApi } from 'winix-api';
import { DeviceLogger } from '../logger';
import { LiveSettings } from './live-settings';
import { clearTimer } from './timers';
import { StatusListener } from './status-source';

// Winix's reason when the purifier closed its own connection, as its Wi-Fi button does.
const CLOSED_BY_PURIFIER = 'CLIENT_INITIATED_DISCONNECT';
// What Winix answers a status request with once it has marked the purifier offline.
const NOT_CONNECTED = 'device not connected';
// What it answers once the purifier has been removed from the account.
const NOT_REGISTERED = 'device not registered';

export interface StatusRequester {
  requestDeviceStatus(deviceId: string): Promise<void>;
}

export class LiveDevice {

  private reportTimer: NodeJS.Timeout | null = null;
  private refreshTimer: NodeJS.Timeout | null = null;
  private replyTimer: NodeJS.Timeout | null = null;
  private onReply: (() => void) | null = null;
  private missedReplies = 0;
  private offline = false;
  private rateLimitedUntil = 0;
  private lateReportsUntil = 0;

  constructor(
    private readonly deviceId: string,
    private readonly requester: StatusRequester,
    private readonly settings: LiveSettings,
    private readonly listener: StatusListener,
    private readonly log: DeviceLogger,
    private readonly onMissedReply: () => void,
    private readonly onUnregistered: () => void,
  ) {
  }

  /** Not answering, with no word from Winix that it went offline. */
  get silent(): boolean {
    return !this.offline && this.missedReplies >= this.settings.unreachableAfterMissedReplies;
  }

  get healthy(): boolean {
    return !this.offline && !this.silent;
  }

  /** Resolves once the purifier has reported or the wait for it ran out. */
  async resume(): Promise<void> {
    this.scheduleReport();
    await this.ask();
  }

  pause(): void {
    this.reportTimer = clearTimer(this.reportTimer);
    this.refreshTimer = clearTimer(this.refreshTimer);
    this.settleReply();
  }

  refresh(): void {
    this.refreshTimer = clearTimer(this.refreshTimer);
    this.refreshTimer = setTimeout(() => this.ask(), this.settings.refreshDelayMs);
  }

  handle(event: WinixEvent): void {
    if (event.type === 'presence') {
      this.log.debug('live:presence', event.connected ? 'connected' : `disconnected (${event.disconnectReason})`);
      this.logPresence(event.connected, event.disconnectReason);
      this.offline = !event.connected;
      this.lateReportsUntil = event.connected ? 0 : Date.now() + this.settings.lateReportWindowMs;
      this.listener.reachable(event.connected);
      return;
    }

    if (event.apiNo !== WinixEventApi.Status && event.apiNo !== WinixEventApi.Sensors) {
      return;
    }
    if (Date.now() < this.lateReportsUntil) {
      return;
    }

    this.log.debug('live:event', event.apiNo, JSON.stringify(event.attributes));
    this.offline = false;
    this.missedReplies = 0;
    this.listener.status(parseStatusAttributes(event.attributes));

    if (event.apiNo !== WinixEventApi.Status) {
      return;
    }
    this.settleReply();
  }

  private logPresence(connected: boolean, reason?: string): void {
    if (connected === !this.offline) {
      return;
    }
    if (connected) {
      this.log.info('reconnected to Winix');
      return;
    }
    if (reason === CLOSED_BY_PURIFIER) {
      this.log.warn('Wi-Fi was turned off at the purifier. Press its Wi-Fi button to bring it back');
      return;
    }
    this.log.warn(`lost its connection to Winix (${reason ?? 'offline'})`);
  }

  private scheduleReport(): void {
    this.reportTimer = clearTimer(this.reportTimer);
    this.reportTimer = setTimeout(() => {
      this.scheduleReport();
      this.ask();
    }, this.settings.reportIntervalMs);
  }

  private async ask(): Promise<void> {
    if (Date.now() < this.rateLimitedUntil) {
      return;
    }

    const reply = this.waitForReply();
    try {
      this.log.debug('live:ask()');
      await this.requester.requestDeviceStatus(this.deviceId);
    } catch (e: unknown) {
      this.settleReply();
      this.onRequestError(e);
    }
    await reply;
  }

  private onRequestError(e: unknown): void {
    if (e instanceof RateLimitError) {
      const pauseMs = e.retryAfterMs ?? this.settings.rateLimitPauseMs;
      this.rateLimitedUntil = Date.now() + pauseMs;
      this.log.warn(`live:ask() rate limited by Winix, not asking again for ${Math.round(pauseMs / 1000)}s`);
      return;
    }
    const err = e as Error;
    if (err.message === NOT_CONNECTED) {
      this.wentOffline();
      return;
    }
    if (err.message === NOT_REGISTERED) {
      this.wentOffline();
      this.onUnregistered();
      return;
    }
    this.log.debug(`live:ask() ${err.constructor?.name ?? 'Error'}: ${err.message}`);
  }

  private wentOffline(): void {
    this.logPresence(false);
    this.offline = true;
    this.listener.reachable(false);
  }

  private waitForReply(): Promise<void> {
    this.settleReply();
    return new Promise(resolve => {
      this.onReply = resolve;
      this.replyTimer = setTimeout(() => this.onNoReply(), this.settings.replyTimeoutMs);
    });
  }

  private onNoReply(): void {
    this.settleReply();
    this.missedReplies++;
    this.log.debug(`live:ask() no reply (${this.missedReplies} in a row)`);
    if (this.missedReplies === this.settings.unreachableAfterMissedReplies && !this.offline) {
      this.log.warn('Not answering live update requests. If it stays unresponsive while the Winix app can reach it, turn off Live Updates.');
    }
    if (this.missedReplies >= this.settings.unreachableAfterMissedReplies) {
      this.listener.reachable(false);
    }
    this.onMissedReply();
  }

  private settleReply(): void {
    this.replyTimer = clearTimer(this.replyTimer);
    const onReply = this.onReply;
    this.onReply = null;
    onReply?.();
  }
}
