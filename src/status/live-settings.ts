import { Logger } from 'homebridge';
import { WinixPlatformConfig } from '../config';

export interface LiveSettings {
  reportIntervalMs: number;
  refreshDelayMs: number;
  replyTimeoutMs: number;
  unreachableAfterMissedReplies: number;
  reconnectMinMs: number;
  reconnectMaxMs: number;
  rateLimitPauseMs: number;
  lateReportWindowMs: number;
}

const DEFAULT_REPORT_INTERVAL_SECONDS = 300;
const MIN_REPORT_INTERVAL_SECONDS = 60;

export const DEFAULT_LIVE_SETTINGS: LiveSettings = {
  reportIntervalMs: DEFAULT_REPORT_INTERVAL_SECONDS * 1000,
  refreshDelayMs: 3000,
  replyTimeoutMs: 10 * 1000,
  unreachableAfterMissedReplies: 2,
  reconnectMinMs: 5 * 1000,
  reconnectMaxMs: 5 * 60 * 1000,
  // Used when Winix sends no Retry-After.
  rateLimitPauseMs: 10 * 60 * 1000,
  // A reading sent just before a purifier drops off can arrive after Winix says it left.
  lateReportWindowMs: 10 * 1000,
};

export function liveSettings(config: WinixPlatformConfig, log: Pick<Logger, 'info'>): LiveSettings {
  const configuredSeconds = config.liveReportIntervalSeconds ?? DEFAULT_REPORT_INTERVAL_SECONDS;
  const effectiveSeconds = Math.max(configuredSeconds, MIN_REPORT_INTERVAL_SECONDS);
  if (effectiveSeconds > configuredSeconds) {
    log.info(`Live report interval raised from ${configuredSeconds}s to ${effectiveSeconds}s, the minimum`);
  }
  return { ...DEFAULT_LIVE_SETTINGS, reportIntervalMs: effectiveSeconds * 1000 };
}
