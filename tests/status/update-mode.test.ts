import { describe, it, expect, vi, beforeEach } from 'vitest';
import { UpdateMode } from '../../src/status/update-mode';

describe('UpdateMode', () => {
  const log = { warn: vi.fn(), info: vi.fn() };
  let updates: UpdateMode;

  beforeEach(() => {
    vi.resetAllMocks();
    updates = new UpdateMode(log, 90);
  });

  it('says nothing when live updates work from the start', () => {
    updates.changed('live');

    expect(log.warn).not.toHaveBeenCalled();
    expect(log.info).not.toHaveBeenCalled();
  });

  it('warns when polling takes over, with how often purifiers are checked', () => {
    updates.changed('live');
    updates.changed(undefined);
    updates.changed('polling');

    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('checked every 90 seconds'));
  });

  it('warns when polling runs from the start', () => {
    updates.changed('polling');

    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it('says when live updates are back', () => {
    updates.changed('polling');
    updates.changed('live');

    expect(log.info).toHaveBeenCalledWith('Live updates from Winix are back');
  });

  it('says nothing about a drop that reconnects before polling takes over', () => {
    updates.changed('live');
    updates.changed(undefined);
    updates.changed('live');

    expect(log.warn).not.toHaveBeenCalled();
    expect(log.info).not.toHaveBeenCalled();
  });

  it('does not repeat itself', () => {
    updates.changed('polling');
    updates.changed('polling');

    expect(log.warn).toHaveBeenCalledTimes(1);
  });
});
