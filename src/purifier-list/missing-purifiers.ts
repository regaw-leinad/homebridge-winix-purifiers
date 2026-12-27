/** Kept with a purifier that Winix stopped listing, until it is listed again. */
export interface Missing {
  since: number;
  lists: number;
}

export interface MissingSettings {
  /** How long a purifier has to be missing before it is removed. */
  afterMs: number;
  /** How many lists in a row it has to be missing from. */
  lists: number;
}

export const DEFAULT_MISSING_SETTINGS: MissingSettings = {
  afterMs: 24 * 60 * 60 * 1000,
  lists: 3,
};

/** Call for every list Winix answered with that leaves the purifier out. */
export function missedAgain(missing: Missing | undefined, now: number): Missing {
  return missing ? { since: missing.since, lists: missing.lists + 1 } : { since: now, lists: 1 };
}

// Removing an accessory loses its room, scenes and automations, so one short list is not enough.
export function isGone(missing: Missing, settings: MissingSettings, now: number): boolean {
  return missing.lists >= settings.lists && now - missing.since >= settings.afterMs;
}
