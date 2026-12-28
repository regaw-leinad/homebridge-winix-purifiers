import { describe, expect, it } from 'vitest';
import { isPurifier } from '../src/purifiers';

describe('isPurifier', () => {
  it.each(['Air01', 'Air06', 'AIir11', ''])('takes product group "%s" as a purifier', (productGroup) => {
    expect(isPurifier({ productGroup })).toBe(true);
  });

  it.each(['Deh01', 'Deh05', 'Acn01'])('leaves out product group "%s"', (productGroup) => {
    expect(isPurifier({ productGroup })).toBe(false);
  });

  it('takes a device with no product group as a purifier', () => {
    expect(isPurifier({} as { productGroup: string })).toBe(true);
  });
});
