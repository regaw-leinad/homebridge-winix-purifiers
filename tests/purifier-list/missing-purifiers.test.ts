import { describe, expect, it } from 'vitest';
import { isGone, missedAgain, MissingSettings } from '../../src/purifier-list/missing-purifiers';

const HOUR_MS = 60 * 60 * 1000;
const SETTINGS: MissingSettings = { afterMs: 24 * HOUR_MS, lists: 3 };
const START = 1_000_000;

describe('a purifier missing from the list', () => {
  it('starts counting at the first list it is missing from', () => {
    expect(missedAgain(undefined, START)).toEqual({ since: START, lists: 1 });
  });

  it('keeps when it went missing and counts every list after', () => {
    const second = missedAgain(missedAgain(undefined, START), START + HOUR_MS);

    expect(second).toEqual({ since: START, lists: 2 });
  });

  it('is not gone after one list, however long ago that was', () => {
    expect(isGone({ since: START, lists: 1 }, SETTINGS, START + 48 * HOUR_MS)).toBe(false);
  });

  it('is not gone after many lists in a short time', () => {
    expect(isGone({ since: START, lists: 50 }, SETTINGS, START + 23 * HOUR_MS)).toBe(false);
  });

  it('is gone once it was missing from enough lists for long enough', () => {
    expect(isGone({ since: START, lists: 3 }, SETTINGS, START + 24 * HOUR_MS)).toBe(true);
  });
});
