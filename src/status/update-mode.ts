import { Logger } from 'homebridge';

const POLLING = 'polling';

/** Says in the log when polling takes over from live updates, and when they return. */
export class UpdateMode {

  private current?: string;

  constructor(
    private readonly log: Pick<Logger, 'warn' | 'info'>,
    private readonly pollSeconds: number,
  ) {
  }

  changed(mode: string | undefined): void {
    // Nothing is in use while live updates reconnect. The last mode stands until one is.
    if (mode === undefined || mode === this.current) {
      return;
    }
    const previous = this.current;
    this.current = mode;

    if (mode === POLLING) {
      this.log.warn(
        'Live updates from Winix are not available, so each purifier is checked ' +
        `every ${this.pollSeconds} seconds until they return`,
      );
      return;
    }
    if (previous === POLLING) {
      this.log.info('Live updates from Winix are back');
    }
  }
}
