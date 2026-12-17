import { describe, expect, it } from 'vitest';
import { isUniqueViolation, postgresError } from '../../src/db/errors.js';

describe('PostgreSQL errors', () => {
  it('finds the constraint and code together under driver wrappers', () => {
    const conflict = { code: '23505', constraint: 'variants_sku_unique' };
    const wrapped = new Error('query failed', { cause: { code: 'ERR_QUERY', cause: conflict } });
    expect(postgresError(wrapped)).toEqual(conflict);
    expect(isUniqueViolation(wrapped)).toBe(true);
  });

  it('preserves retryable errors without reporting a conflict', () => {
    for (const code of ['40001', '40P01']) {
      expect(postgresError({ cause: { code } })?.code).toBe(code);
      expect(isUniqueViolation({ code })).toBe(false);
    }
  });

  it('stops on cycles and ignores non-database values', () => {
    const cyclic: { cause?: unknown } = {};
    cyclic.cause = cyclic;
    for (const value of [cyclic, null, undefined, 'error', { code: 23505 }]) {
      expect(postgresError(value)).toBeUndefined();
    }
  });
});
