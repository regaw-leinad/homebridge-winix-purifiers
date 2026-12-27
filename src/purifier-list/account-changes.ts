import { PurifierSightings } from '../status/live-status-source';

/** What the live connection saw that the purifier list does not explain yet. */
export class AccountChanges implements PurifierSightings {

  private readonly unexplained = new Set<string>();
  private readonly ignored = new Set<string>();
  private readonly unregisteredIds = new Set<string>();

  /** refresh asks for the list to be read again. */
  constructor(private readonly refresh: () => void) {
  }

  unknown(deviceId: string): void {
    if (this.ignored.has(deviceId)) {
      return;
    }
    this.unexplained.add(deviceId);
    this.refresh();
  }

  unregistered(deviceId: string): void {
    if (this.unregisteredIds.has(deviceId)) {
      return;
    }
    this.unregisteredIds.add(deviceId);
    this.refresh();
  }

  /**
   * Call with the purifiers Winix listed. A reporter the list still lacks, like a dehumidifier, is
   * left to the regular refresh.
   */
  explained(listed: string[]): void {
    listed.forEach(deviceId => {
      this.ignored.delete(deviceId);
      this.unregisteredIds.delete(deviceId);
    });
    this.unexplained.forEach(deviceId => listed.includes(deviceId) || this.ignored.add(deviceId));
    this.unexplained.clear();
  }
}
