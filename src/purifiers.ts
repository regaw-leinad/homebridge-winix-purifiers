import { WinixDevice } from 'winix-api';

const NOT_PURIFIER_GROUPS = ['deh', 'acn'];

export function isPurifier(device: Pick<WinixDevice, 'productGroup'>): boolean {
  const group = (device.productGroup ?? '').toLowerCase();
  return !NOT_PURIFIER_GROUPS.some(prefix => group.startsWith(prefix));
}
