interface Hold {
  value: unknown;
  until: number;
}

export interface HeldCommand {
  /** The command was accepted: keep holding for the settle time, then let reports win again. */
  settle(): void;
  /** The command failed. Returns false if a newer command has taken over these values. */
  cancel(): boolean;
}

/** Keeps values that were just commanded from being undone by reports that predate the command. */
export class CommandHold<T extends object> {
  private readonly holds = new Map<keyof T, Hold>();

  constructor(private readonly settleMs: number) {}

  begin(expected: Partial<T>): HeldCommand {
    const mine = (Object.keys(expected) as (keyof T)[]).map(key => {
      const hold: Hold = { value: expected[key], until: Infinity };
      this.holds.set(key, hold);
      return { key, hold };
    });
    const current = () => mine.filter(({ key, hold }) => this.holds.get(key) === hold);

    return {
      settle: () => current().forEach(({ hold }) => {
        hold.until = Date.now() + this.settleMs;
      }),
      cancel: () => {
        const owned = current();
        owned.forEach(({ key }) => this.holds.delete(key));
        return owned.length === mine.length;
      },
    };
  }

  /** Returns the report without the values that contradict a command still being held. */
  accept(report: Partial<T>): Partial<T> {
    const accepted = { ...report };

    for (const [key, hold] of this.holds) {
      if (Date.now() >= hold.until) {
        this.holds.delete(key);
        continue;
      }
      if (!(key in report)) {
        continue;
      }
      if (report[key] === hold.value) {
        this.holds.delete(key);
        continue;
      }
      delete accepted[key];
    }

    return accepted;
  }
}
