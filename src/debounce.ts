import { CharacteristicValue } from 'homebridge';

/**
 * Coalesce rapid calls into one call with the latest value. Returns without waiting for the
 * write, which can outlast HAP's 3s warning and 10s timeout.
 */
export function debounce(
  func: (arg: CharacteristicValue) => Promise<void>,
  delay: number,
  onError: (e: unknown) => void,
): (arg: CharacteristicValue) => Promise<void> {
  let timeoutId: NodeJS.Timeout | undefined;
  return async (arg: CharacteristicValue) => {
    clearTimeout(timeoutId);
    // Nothing awaits the write, so an uncaught rejection here would stop Homebridge.
    timeoutId = setTimeout(() => func(arg).catch(onError), delay);
  };
}
