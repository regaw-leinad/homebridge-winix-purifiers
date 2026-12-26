import { describe, it, expect } from 'vitest';
import { RequestWindow } from '../../src/status/request-window';

describe('RequestWindow', () => {
  it('should not wait while under the limit', () => {
    const window = new RequestWindow(3, 1000);
    window.record(0);
    window.record(100);

    expect(window.waitMs(200)).toBe(0);
  });

  it('should wait until the oldest request leaves the window once full', () => {
    const window = new RequestWindow(3, 1000);
    window.record(0);
    window.record(100);
    window.record(200);

    expect(window.waitMs(300)).toBe(700);
  });

  it('should free a slot once a request is a full window old', () => {
    const window = new RequestWindow(2, 1000);
    window.record(0);
    window.record(500);

    expect(window.waitMs(999)).toBe(1);
    expect(window.waitMs(1000)).toBe(0);
  });

  it('should wait for enough requests to expire when over the limit', () => {
    const window = new RequestWindow(2, 1000);
    window.record(0);
    window.record(100);
    window.record(200);

    expect(window.waitMs(300)).toBe(800);
  });

  it('should never let one through when there is no room at all', () => {
    expect(new RequestWindow(0, 1000).waitMs(0)).toBe(Infinity);
  });
});
