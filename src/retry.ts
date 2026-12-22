import { UpstreamUnavailableError } from 'winix-api';

/**
 * Runs send again, once, if Winix was briefly unavailable. Only for requests that are safe to repeat.
 */
export async function retryAfterBlip<T>(send: () => Promise<T>, delayMs: number): Promise<T> {
  try {
    return await send();
  } catch (e) {
    if (!(e instanceof UpstreamUnavailableError)) {
      throw e;
    }
  }

  await new Promise(resolve => setTimeout(resolve, delayMs));
  return await send();
}
