/** Coalesce rapid calls into one call with the latest value. Resolves without waiting for it. */
export function debounce<T>(
  func: (arg: T) => Promise<void>,
  delay: number,
  onError: (e: unknown) => void,
): (arg: T) => Promise<void> {
  let timeoutId: NodeJS.Timeout | undefined;
  return async (arg: T) => {
    clearTimeout(timeoutId);
    timeoutId = setTimeout(() => func(arg).catch(onError), delay);
  };
}
