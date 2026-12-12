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
