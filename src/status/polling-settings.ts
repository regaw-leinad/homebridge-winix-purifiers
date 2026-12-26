import { Logger } from 'homebridge';
import { WinixPlatformConfig } from '../config';

export interface PollingSettings {
  intervalMs: number;
  refreshDelayMs: number;
  failedFetchRetryMs: number;
  maxBackoffMs: number;
  unreachableAfterFailures: number;
  requestsPerWindow: number;
  windowMs: number;
  rateLimitPauseMs: number;
  rateLimitMarginMs: number;
}

// Winix rate limits each purifier's status requests.
const MIN_POLL_INTERVAL_SECONDS = 90;

export const DEFAULT_POLLING_SETTINGS: PollingSettings = {
  intervalMs: MIN_POLL_INTERVAL_SECONDS * 1000,
  refreshDelayMs: 3000,
  failedFetchRetryMs: 90 * 1000,
  maxBackoffMs: 5 * 60 * 1000,
  unreachableAfterFailures: 3,
  // Winix blocks a device's status after about 10 requests in 10 minutes; stay under it, refreshes included.
  requestsPerWindow: 8,
  windowMs: 10 * 60 * 1000,
  // Used when Winix sends no Retry-After.
  rateLimitPauseMs: 10 * 60 * 1000,
  // Winix keeps a device blocked a little past its Retry-After.
  rateLimitMarginMs: 30 * 1000,
};

/** What the limit leaves over for reads after a command once the regular polls are counted. */
export function earlyReadsPerWindow(settings: PollingSettings): number {
  const regular = Math.ceil(settings.windowMs / settings.intervalMs);
  return Math.max(0, settings.requestsPerWindow - regular);
}

export function pollingSettings(config: WinixPlatformConfig, log: Pick<Logger, 'info'>): PollingSettings {
  const configuredSeconds = config.pollIntervalSeconds ?? MIN_POLL_INTERVAL_SECONDS;
  const effectiveSeconds = Math.max(configuredSeconds, MIN_POLL_INTERVAL_SECONDS);
  if (effectiveSeconds > configuredSeconds) {
    log.info(`Poll interval raised from ${configuredSeconds}s to ${effectiveSeconds}s, the minimum that stays under Winix's rate limit`);
  }
  return { ...DEFAULT_POLLING_SETTINGS, intervalMs: effectiveSeconds * 1000 };
}
