import { describe, expect, it } from 'vitest';
import { suggestQty } from '../../src/modules/admin/reorderRouter.js';

describe('suggestQty', () => {
  it('covers the next period of sales plus the safety line', () => {
    // 30 sold in 30 days = 1/day; cover 30 days + 2 safety - 1 on hand = 31.
    expect(suggestQty(1, 30, 30, 30, 2)).toBe(31);
    expect(suggestQty(0, 15, 30, 14, 2)).toBe(9);
  });
  it('lifts slow sizes just above the line, and never goes negative', () => {
    expect(suggestQty(2, 0, 30, 30, 2)).toBe(1);
    expect(suggestQty(0, 0, 30, 30, 2)).toBe(3);
    expect(suggestQty(50, 1, 30, 30, 2)).toBe(0);
  });
});
