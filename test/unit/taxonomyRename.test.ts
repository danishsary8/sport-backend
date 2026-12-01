import { describe, expect, it } from 'vitest';
import { renameInPayload, renameInRule } from '../../src/modules/admin/taxonomyRouter.js';

describe('renaming a slug in saved links', () => {
  it('updates lists, links and rail queries, and leaves other kinds alone', () => {
    expect(renameInPayload('brand', { brands: ['a', 'b'] }, 'a', 'z')).toEqual({ brands: ['z', 'b'] });
    expect(renameInPayload('category', { link: { category: 'a' } }, 'a', 'z')).toEqual({ link: { category: 'z' } });
    expect(renameInPayload('category', { query: { category: 'a', sort: 'new' } }, 'a', 'z')).toEqual({ query: { category: 'z', sort: 'new' } });
    expect(renameInPayload('brand', { categories: ['a'] }, 'a', 'z')).toEqual({ categories: ['a'] });
    expect(renameInRule('brand', { brand: ['a', 'c'], category: 'a' }, 'a', 'z')).toEqual({ brand: ['z', 'c'], category: 'a' });
  });
});
