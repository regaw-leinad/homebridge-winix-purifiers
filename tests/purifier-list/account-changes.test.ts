import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountChanges } from '../../src/purifier-list/account-changes';

describe('AccountChanges', () => {
  const refresh = vi.fn();
  let changes: AccountChanges;

  beforeEach(() => {
    refresh.mockClear();
    changes = new AccountChanges(refresh);
  });

  it('asks for the list when an unknown purifier reports', () => {
    changes.unknown('new');

    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('stops asking for a reporter the list does not have', () => {
    changes.unknown('dehumidifier');
    changes.explained(['office']);
    changes.unknown('dehumidifier');

    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('asks again for a purifier that was listed and later reports as unknown', () => {
    changes.unknown('bedroom');
    changes.explained(['office', 'bedroom']);
    changes.unknown('bedroom');

    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('asks once for a purifier Winix keeps calling not registered', () => {
    changes.unregistered('office');
    changes.unregistered('office');

    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('asks again when a purifier is not registered after being listed again', () => {
    changes.unregistered('office');
    changes.explained(['office']);
    changes.unregistered('office');

    expect(refresh).toHaveBeenCalledTimes(2);
  });
});
