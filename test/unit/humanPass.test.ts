import { describe, expect, it } from 'vitest';
import { HUMAN_PASS_TTL_MS, HumanPasses } from '../../src/modules/auth/humanPass.js';

describe('HumanPasses', () => {
  it('redeems a fresh pass exactly once', () => {
    const passes = new HumanPasses('secret');
    const pass = passes.issue();
    expect(passes.redeem(pass)).toBe(true);
    expect(passes.redeem(pass)).toBe(false);
  });

  it('refuses a missing, forged or tampered pass', () => {
    const passes = new HumanPasses('secret');
    expect(passes.redeem(undefined)).toBe(false);
    expect(passes.redeem('')).toBe(false);
    expect(passes.redeem('hp1.abc.9999999999999.fake')).toBe(false);
    expect(new HumanPasses('other-secret').redeem(passes.issue())).toBe(false);
    const pass = passes.issue();
    expect(passes.redeem(pass.replace(/\.\d+\./, '.9999999999999.'))).toBe(false);
  });

  it('refuses a pass after it expires', () => {
    let now = 1_000_000;
    const passes = new HumanPasses('secret', () => now);
    const pass = passes.issue();
    now += HUMAN_PASS_TTL_MS;
    expect(passes.redeem(pass)).toBe(false);
  });

  it('forgets used passes once they have expired', () => {
    let now = 1_000_000;
    const passes = new HumanPasses('secret', () => now);
    passes.redeem(passes.issue());
    expect(passes.usedCount()).toBe(1);
    now += HUMAN_PASS_TTL_MS;
    passes.redeem(passes.issue());
    expect(passes.usedCount()).toBe(1);
  });
});
