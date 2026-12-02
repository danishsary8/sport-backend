import { describe, expect, it } from 'vitest';
import { redactBody } from '../../src/middleware/auditTrail.js';

describe('redactBody', () => {
  it('masks secrets, summarises files and trims long values', () => {
    expect(redactBody({ name: 'A', password: 'x', apiKey: 'k', nested: { token: 't', ok: 1 } })).toEqual({ name: 'A', password: '••••', apiKey: '••••', nested: { token: '••••', ok: 1 } });
    expect(redactBody(Buffer.from('abc'))).toEqual({ file: '3 bytes' });
    expect(String(redactBody('x'.repeat(400)))).toMatch(/400 characters/);
    expect((redactBody(Array.from({ length: 60 }, (_, i) => i)) as unknown[]).at(-1)).toBe('… 10 more');
    expect(redactBody(undefined)).toBeNull();
  });
});
