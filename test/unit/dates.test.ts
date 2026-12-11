import { describe, expect, it } from 'vitest';
import { isCalendarDay } from '../../src/lib/dates.js';

describe('isCalendarDay', () => {
  it('accepts real days, leap days included', () => {
    for (const d of ['2026-01-01', '2026-12-31', '2028-02-29', '2000-02-29']) expect(isCalendarDay(d), d).toBe(true);
  });
  it('refuses days that do not exist and anything not YYYY-MM-DD', () => {
    for (const d of ['2026-02-29', '1900-02-29', '2026-02-31', '2026-04-31', '2026-13-01', '2026-00-10', '2026-01-00', '2026-1-1', '20260101', '', '2026-01-01T00:00'])
      expect(isCalendarDay(d), d).toBe(false);
  });
});
