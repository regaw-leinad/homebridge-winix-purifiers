import { clearTimer } from './timers';

/** Runs a refresh when asked, and at most once per cooldown however often that is. */
export class RefreshRequests {

  private cooling: NodeJS.Timeout | null = null;
  private askedWhileCooling = false;
  private refresh: (() => Promise<void>) | null = null;

  constructor(private readonly cooldownMs: number) {
  }

  /** Requests made before this are dropped. */
  serve(refresh: () => Promise<void>): void {
    this.refresh = refresh;
  }

  request(): void {
    if (!this.refresh) {
      return;
    }
    if (this.cooling) {
      this.askedWhileCooling = true;
      return;
    }
    this.run();
  }

  stop(): void {
    this.cooling = clearTimer(this.cooling);
    this.refresh = null;
  }

  private run(): void {
    this.askedWhileCooling = false;
    this.cooling = setTimeout(() => this.cooled(), this.cooldownMs);
    void this.refresh?.();
  }

  private cooled(): void {
    this.cooling = null;
    if (this.askedWhileCooling) {
      this.run();
    }
  }
}
