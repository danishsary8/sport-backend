import { expect, it, vi } from 'vitest';
import { shareCatalogRead } from '../../src/modules/catalog/router.js';

it('shares overlapping reads by language and drops completed results', async () => {
  const load = vi.fn(async (lang: string) => lang);
  const read = shareCatalogRead(load);
  expect(await Promise.all([read('en'), read('km'), read('en')])).toEqual(['en', 'km', 'en']);
  expect(load).toHaveBeenCalledTimes(2);
  await read('en');
  expect(load).toHaveBeenCalledTimes(3);
});

it('allows a fresh read immediately after a failed query', async () => {
  const load = vi.fn(async () => 'recovered').mockRejectedValueOnce(new Error('offline'));
  const read = shareCatalogRead(load);
  await expect(read('en')).rejects.toThrow('offline');
  await expect(read('en')).resolves.toBe('recovered');
});

it('coalesces identical parsed queries only while they overlap', async () => {
  const load = vi.fn(async (q: { lang: string; page: number }) => q.page);
  const read = shareCatalogRead(load);
  const first = { lang: 'km', page: 1 };
  expect(await Promise.all([read(first), read({ ...first }), read({ ...first, page: 2 }), read({ ...first, lang: 'en' })])).toEqual([1, 1, 2, 1]);
  expect(load).toHaveBeenCalledTimes(3);
  await read(first);
  expect(load).toHaveBeenCalledTimes(4);
});
