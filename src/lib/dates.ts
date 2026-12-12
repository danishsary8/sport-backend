import { z } from 'zod';

/** True when `value` is a YYYY-MM-DD date that exists on the calendar (2026-02-31 does not). */
export function isCalendarDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** A query parameter holding a real calendar day, so the database never sees an impossible date. */
export const calendarDay = z.string().refine(isCalendarDay, 'Use a real date as YYYY-MM-DD');
