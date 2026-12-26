export class RequestWindow {

  private readonly sentAt: number[] = [];

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {
  }

  record(now = Date.now()): void {
    this.prune(now);
    this.sentAt.push(now);
  }

  waitMs(now = Date.now()): number {
    if (this.limit <= 0) {
      return Infinity;
    }
    this.prune(now);
    if (this.sentAt.length < this.limit) {
      return 0;
    }
    return this.sentAt[this.sentAt.length - this.limit] + this.windowMs - now;
  }

  private prune(now: number): void {
    while (this.sentAt.length > 0 && this.sentAt[0] <= now - this.windowMs) {
      this.sentAt.shift();
    }
  }
}
