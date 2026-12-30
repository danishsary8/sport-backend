import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Database } from '../../src/db/client.js';
import { memberApp } from '../helpers/app.js';
import { CATALOG, setProductStock, withCatalog } from '../helpers/catalog.js';
import { closeTestDb, testDb } from '../helpers/db.js';

let database: Database;
let app: ReturnType<typeof memberApp>['app'];

beforeAll(async () => {
  database = await testDb();
  await withCatalog(database);
  app = memberApp(database).app;
});
afterAll(closeTestDb);

const list = (query = '') => request(app).get(`/v1/catalog/products${query}`);
const facets = (query = '') => request(app).get(`/v1/catalog/filters${query}`);
type Card = { slug: string; brand: { slug: string }; category: string; priceCents: number; compareAtCents: number | null; discountPct: number | null; sizes: string[]; availability: string; lowStockCount: number | null; imageUrl: string };
const cards = (res: { body: { products: Card[] } }) => res.body.products;

describe('GET /v1/catalog/products', () => {
  it('returns the first page of active products with cache headers', async () => {
    const res = await list();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ total: 80, page: 1, pageSize: 24 });
    expect(cards(res)).toHaveLength(24);
    expect(res.headers['cache-control']).toBe('public, no-cache');
    expect(res.headers['server-timing']).toMatch(/^catalog;dur=\d+\.\d$/);
    expect(cards(res)[0]!.imageUrl).toMatch(/^\/assets\/catalog\/.+\.jpg$/);
  });

  it('reads the first page and its total in one database statement', async () => {
    const execute = vi.spyOn(database.db, 'execute');
    try {
      const res = await list();
      expect(res.body.total).toBe(80);
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      execute.mockRestore();
    }
  });

  it('preserves totals beyond the last page and for empty filters', async () => {
    expect((await list('?page=5')).body).toMatchObject({ products: [], total: 80 });
    expect((await list('?brand=missing-brand')).body).toMatchObject({ products: [], total: 0 });
  });

  it('filters by category', async () => {
    const res = await list('?category=jerseys&pageSize=48');
    expect(res.body.total).toBe(CATALOG.filter((p) => p.category === 'jerseys').length);
    expect(cards(res).every((c) => c.category === 'jerseys')).toBe(true);
  });

  it('treats repeated values as OR', async () => {
    const res = await list('?brand=nike&brand=adidas&pageSize=48');
    expect(res.body.total).toBeGreaterThan(0);
    expect(new Set(cards(res).map((c) => c.brand.slug))).toEqual(new Set(['nike', 'adidas']));
  });

  it('filters by size', async () => {
    const res = await list(`?size=${encodeURIComponent('EU 42')}&pageSize=48`);
    expect(res.body.total).toBeGreaterThan(0);
    expect(cards(res).every((c) => c.sizes.includes('EU 42'))).toBe(true);
  });

  it('filters by price range in cents', async () => {
    const res = await list('?priceMin=3000&priceMax=4000&pageSize=48');
    expect(res.body.total).toBeGreaterThan(0);
    expect(cards(res).every((c) => c.priceCents >= 3000 && c.priceCents <= 4000)).toBe(true);
  });

  it('sorts by price', async () => {
    const prices = cards(await list('?sort=price_asc&pageSize=48')).map((c) => c.priceCents);
    expect(prices).toEqual([...prices].sort((a, b) => a - b));
    const desc = cards(await list('?sort=price_desc&pageSize=48')).map((c) => c.priceCents);
    expect(desc).toEqual([...desc].sort((a, b) => b - a));
  });

  it('puts discounted products first when sorting by discount', async () => {
    const res = cards(await list('?sort=discount'));
    expect(res[0]!.compareAtCents).not.toBeNull();
    expect(res[0]!.discountPct).toBeGreaterThan(0);
  });

  it('searches names', async () => {
    const res = await list('?q=cambodia');
    expect(cards(res).map((c) => c.slug)).toContain('cambodia-national-team-home-jersey-varaman');
  });

  it('survives LIKE wildcards and quotes in the search', async () => {
    const res = await list(`?q=${encodeURIComponent("%_'\\")}`);
    expect(res.status).toBe(200);
  });

  it('returns an empty page past the end with the real total', async () => {
    const res = await list('?page=999');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ products: [], total: 80 });
  });

  it('rejects bad paging, ranges and sorts', async () => {
    expect((await list('?pageSize=1000')).status).toBe(400);
    expect((await list('?page=0')).status).toBe(400);
    expect((await list('?priceMin=5000&priceMax=100')).status).toBe(400);
    expect((await list('?priceMin=-1')).status).toBe(400);
    expect((await list('?sort=nope')).status).toBe(400);
  });

  it('shows sold-out products as out, and hides them with inStockOnly', async () => {
    const slug = 'cambodia-national-team-home-jersey-varaman';
    await setProductStock(database, slug, 0);
    const all = cards(await list('?q=cambodia&pageSize=48'));
    expect(all.find((c) => c.slug === slug)?.availability).toBe('out');
    const inStock = cards(await list('?q=cambodia&inStockOnly=true&pageSize=48'));
    expect(inStock.map((c) => c.slug)).not.toContain(slug);
    await setProductStock(database, slug, 10);
  });

  it('hides draft products', async () => {
    await database.pool.query("update products set status = 'draft' where slug = 'cambodia-national-team-home-jersey-varaman'");
    const res = await list('?q=cambodia&pageSize=48');
    expect(cards(res).map((c) => c.slug)).not.toContain('cambodia-national-team-home-jersey-varaman');
    await database.pool.query("update products set status = 'active' where slug = 'cambodia-national-team-home-jersey-varaman'");
  });

  it('never reveals a stock count above 3', async () => {
    const res = await list('?pageSize=48');
    for (const c of cards(res)) {
      if (c.lowStockCount !== null) expect(c.lowStockCount).toBeLessThanOrEqual(3);
      expect(JSON.stringify(c)).not.toMatch(/onHand|on_hand|reserved/);
    }
  });
});

describe('GET /v1/catalog/filters', () => {
  type Facet = { key: string; options?: { value: string; count: number; selected: boolean }[]; range?: { buckets: { count: number }[] } };
  const facet = (res: { body: { facets: Facet[] } }, key: string) => res.body.facets.find((f) => f.key === key)!;

  it('counts brands within the selected category only', async () => {
    const res = await facets('?category=boots');
    const bootBrandNames = new Set(CATALOG.filter((p) => p.category === 'boots').map((p) => p.brand));
    const brandOptions = facet(res, 'brand').options! as unknown as { value: string; label: string; count: number }[];
    expect(brandOptions.length).toBe(bootBrandNames.size);
    for (const o of brandOptions) expect(bootBrandNames.has(o.label)).toBe(true);
    expect(brandOptions.reduce((n, o) => n + o.count, 0)).toBe(res.body.total);
  });

  it('keeps other categories selectable with their counts', async () => {
    const res = await facets('?category=boots');
    const categories = facet(res, 'category').options!;
    expect(categories.find((o) => o.value === 'boots')).toMatchObject({ selected: true });
    expect(categories.find((o) => o.value === 'jerseys')!.count).toBeGreaterThan(0);
  });

  it('still returns facets when nothing matches', async () => {
    // Mizuno only makes boots here: the combination is empty, but dropping either filter isn't.
    const res = await facets('?brand=mizuno&category=balls');
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(0);
    expect(facet(res, 'category').options!.find((o) => o.value === 'boots')!.count).toBeGreaterThan(0);
    expect(facet(res, 'brand').options!.find((o) => o.value === 'molten')!.count).toBeGreaterThan(0);
    expect(facet(res, 'brand').options!.find((o) => o.value === 'mizuno')).toMatchObject({ selected: true, count: 0 });
  });

  it('has price buckets that add up to the total', async () => {
    const res = await facets('?category=jerseys');
    const buckets = facet(res, 'price').range!.buckets;
    expect(buckets.reduce((n, b) => n + b.count, 0)).toBe(res.body.total);
  });

  it('keeps the price facet independent of the chosen price range', async () => {
    const all = facet(await facets('?category=boots'), 'price').range!;
    const capped = facet(await facets('?category=boots&priceMax=5000'), 'price').range! as unknown as typeof all & { max: number };
    expect(capped.buckets.map((b) => b.count)).toEqual(all.buckets.map((b) => b.count));
    expect(capped.max).toBe((all as unknown as { max: number }).max);
  });
});

describe('empty parameters', () => {
  it('treats cleared filters as not set', async () => {
    expect((await list('?priceMax=&priceMin=&category=&collection=')).body.total).toBe(80);
    expect((await list('?priceMax=%20')).body.total).toBe(80);
  });
});

describe('national teams by continent, and seasons', () => {
  const nationals = (CATALOG as { category: string; league?: string; club?: string; season?: string }[]).filter((p) => p.category === 'jerseys' && p.league === 'International');
  const ofCountries = (...names: string[]) => nationals.filter((p) => names.some((n) => p.club!.startsWith(n))).length;

  it('filters national-team kits by continent', async () => {
    const sa = await list('?category=jerseys&continent=south-america&pageSize=48');
    expect(sa.body.total).toBe(ofCountries('Argentina', 'Brazil'));
    const asia = await list('?category=jerseys&continent=asia&continent=south-america&pageSize=48');
    expect(asia.body.total).toBe(ofCountries('Argentina', 'Brazil', 'Cambodia', 'Japan', 'South Korea'));
    // Club kits never have a continent.
    const eu = await list('?category=jerseys&continent=europe&pageSize=48');
    expect(eu.body.products.every((p: { slug: string }) => /national-team/.test(p.slug))).toBe(true);
  });

  it('filters by season', async () => {
    const res = await list('?category=jerseys&season=2026/27&pageSize=48');
    expect(res.body.total).toBe((CATALOG as { category: string; season?: string }[]).filter((p) => p.category === 'jerseys' && p.season === '2026/27').length);
  });

  it('offers continents in a fixed order and seasons newest first, with full-year labels', async () => {
    const res = await request(app).get('/v1/catalog/filters?category=jerseys');
    const continent = res.body.facets.find((f: { key: string }) => f.key === 'continent');
    expect(continent.options.map((o: { value: string; label: string }) => [o.value, o.label])).toEqual([
      ['europe', 'Europe'],
      ['south-america', 'South America'],
      ['asia', 'Asia'],
    ]);
    const season = res.body.facets.find((f: { key: string }) => f.key === 'season');
    expect(season.options.map((o: { value: string }) => o.value)).toEqual(['2026/27', '2025/26', '2002', '1998/99']);
    expect(season.options[0].label).toBe('2026–2027');
  });

  it('works out continent and season from the name for products added later', async () => {
    await database.pool.query(`
      with b as (select id from brands where slug = 'nike'), c as (select id from categories where slug = 'jerseys'),
      p as (insert into products (slug, brand_id, category_id, name_i18n, status) select 'morocco-national-team-2030-31-home', b.id, c.id, '{"en":"Morocco National Team 2030/31 Home Jersey"}', 'active' from b, c returning id),
      col as (insert into product_colors (product_id, name) select id, 'Red' from p returning id, product_id)
      insert into variants (product_id, color_id, size_label, size_sort, sku, price_cents) select product_id, id, 'M', 20, 'MAR-3031-M', 1190 from col`);
    try {
      const res = await list('?category=jerseys&continent=africa&season=2030/31');
      expect(res.body.products.map((p: { slug: string }) => p.slug)).toEqual(['morocco-national-team-2030-31-home']);
    } finally {
      await database.pool.query("delete from products where slug = 'morocco-national-team-2030-31-home'");
    }
  });
});

it('matches size, colour and sellable units on one active variant across listing and facets', async () => {
  const slug = 'adidas-f50-elite-messi-signature-edition-fg';
  await setProductStock(database, slug, 10);
  await database.pool.query(
    `with col as (insert into product_colors (product_id, name)
       select id, 'TestBlue' from products where slug = $1 returning id, product_id)
     update variants v set color_id = col.id, size_label = 'Test42'
     from col where v.product_id = col.product_id and v.size_label = 'EU 42'`, [slug]);
  await database.pool.query(
    `update stock s set on_hand = 3, reserved = 2, online_buffer = 1
     from variants v where v.id = s.variant_id and v.size_label = 'Test42'`);
  const check = async (query: string, total: number) => {
    const result = await facets(query);
    expect((await list(query)).body.total).toBe(total);
    expect(result.body.total).toBe(total);
    return result;
  };
  const query = '?size=Test42&color=TESTBLUE';
  const options = (res: Awaited<ReturnType<typeof check>>, key: string) =>
    res.body.facets.find((f: { key: string }) => f.key === key).options;
  const all = await check(query, 1);
  expect(options(all, 'inStockOnly')[0].count).toBe(0);
  expect(options(all, 'size')).toHaveLength(1);
  expect(options(all, 'color')).toHaveLength(1);
  await check('?size=EU+41&color=testblue', 0);
  await check('?size=Test42&inStockOnly=true', 0);
  const filtered = await check(query + '&inStockOnly=true', 0);
  for (const key of ['size', 'color']) {
    expect(options(filtered, key)).toEqual([expect.objectContaining({ selected: true, count: 0 })]);
  }
  await setProductStock(database, slug, 5, 'Test42');
  await check(query + '&size=EU+41&inStockOnly=true', 1);
});
