/** Runs the commands for one purifier one at a time, and keeps what is sent to it spaced apart. */
export class CommandQueue {
  private tail: Promise<unknown> = Promise.resolve();
  private lastSentAt = -Infinity;

  constructor(private readonly gapMs: number) {}

  run<T>(command: () => Promise<T>): Promise<T> {
    const result = this.tail.then(command);
    this.tail = result.catch(() => undefined);
    return result;
  }

  async send<T>(request: () => Promise<T>): Promise<T> {
    const waitMs = this.lastSentAt + this.gapMs - Date.now();
    if (waitMs > 0) {
      await new Promise(resolve => setTimeout(resolve, waitMs));
    }

    try {
      return await request();
    } finally {
      this.lastSentAt = Date.now();
    }
  }
}
