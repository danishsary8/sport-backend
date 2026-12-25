import { searchNeedle } from './searchText.js';
import { sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { AppError } from '../../lib/errors.js';
import { pick, shopLabel, type Lang } from './i18n.js';
import { catalogQuerySchema, escapeLike, searchCondition, railPages, type CatalogQuery } from './listing.js';
import { assetUrl, toCard } from './view.js';

type I18nValue = { en: string; km?: string };

export async function suggest(db: Db, q: string, lang: Lang, assetBase: string) {
  const needle = searchNeedle(q);
  if (!needle) return { products: [], brands: [], categories: [] };
  const pattern = `%${escapeLike(needle)}%`;
  // Suggestions only need the minimum active price, independent of availability.
  const cte = sql`base as (
    select p.id, p.name_i18n, p.slug, p.search_text, p.flags, c.slug as category_slug, min(v.price_cents) as price
    from products p join categories c on c.id = p.category_id
    join variants v on v.product_id = p.id and v.status = 'active'
    where p.status = 'active' group by p.id, c.slug
  )`;
  const [products, brands, categories] = await Promise.all([
    db.execute<{ slug: string; name_i18n: I18nValue; path: string | null; price: number }>(sql`
      with ${cte}
      select base.slug, base.name_i18n, base.price,
        (select pi.path from product_images pi where pi.product_id = base.id order by pi.sort, pi.id limit 1) as path
      from base
      where ${searchCondition(q)}
      order by (base.search_text like ${pattern}) desc, word_similarity(${needle}, base.search_text) desc,
        coalesce((base.flags->>'bestSeller')::boolean, false) desc, base.slug
      limit 6`),
    db.execute<{ slug: string; name: string }>(sql`
      select b.slug, b.name from brands b
      where (lower(b.name) like ${pattern} or similarity(lower(b.name), ${needle}) >= 0.4)
        and exists (select 1 from products p where p.brand_id = b.id and p.status = 'active')
      order by similarity(lower(b.name), ${needle}) desc, b.name limit 4`),
    db.execute<{ slug: string; name_i18n: I18nValue }>(sql`
      select c.slug, c.name_i18n from categories c
      where lower(c.name_i18n->>'en') like ${pattern} or c.slug like ${pattern}
      order by c.sort limit 3`),
  ]);
  return {
    products: products.rows.map((p) => ({
      slug: p.slug,
      name: pick(p.name_i18n, lang),
      imageUrl: assetUrl(assetBase, p.path),
      priceCents: p.price,
    })),
    brands: brands.rows,
    categories: categories.rows.map((c) => ({ slug: c.slug, name: shopLabel(c.name_i18n, lang) })),
  };
}

export async function menu(db: Db, lang: Lang) {
  const cte = sql`base as (
    select p.id, c.slug as category_slug, b.slug as brand_slug, b.name as brand_name
    from products p join categories c on c.id = p.category_id join brands b on b.id = p.brand_id
    where p.status = 'active' and exists (select 1 from variants v where v.product_id = p.id and v.status = 'active')
  )`;
  // One pool checkout and one active-product scan for the header.
  const result = await db.execute<{
    categories: { slug: string; name_i18n: I18nValue; n: number }[];
    brands: { slug: string; name: string; n: number }[];
    collections: { slug: string; name_i18n: I18nValue }[];
  }>(sql`
    with ${cte}
    select
      array_to_json(array(
        select row_to_json(category) from (
          select c.slug, c.name_i18n, count(base.id)::int as n from categories c
          left join base on base.category_slug = c.slug group by c.slug, c.name_i18n, c.sort order by c.sort
        ) category
      )) as categories,
      array_to_json(array(
        select row_to_json(brand) from (
          select base.brand_slug as slug, base.brand_name as name, count(*)::int as n from base
          group by 1, 2 order by 2
        ) brand
      )) as brands,
      array_to_json(array(
        select row_to_json(collection) from (
          select slug, name_i18n from collections where active order by sort, slug
        ) collection
      )) as collections`);
  const { categories, brands, collections } = result.rows[0]!;
  return {
    categories: categories.map((c) => ({ slug: c.slug, name: shopLabel(c.name_i18n, lang), productCount: c.n })),
    brands: brands.map((b) => ({ slug: b.slug, name: b.name, productCount: b.n })),
    collections: collections.map((c) => ({ slug: c.slug, name: shopLabel(c.name_i18n, lang) })),
  };
}

export async function collectionInfo(db: Db, slug: string, lang: Lang) {
  const r = await db.execute<{ slug: string; name_i18n: I18nValue; description_i18n: I18nValue | null }>(
    sql`select slug, name_i18n, description_i18n from collections where slug = ${slug} and active`,
  );
  const c = r.rows[0];
  if (!c) throw new AppError('not_found', 404, 'Collection not found');
  return { slug: c.slug, name: shopLabel(c.name_i18n, lang), description: pick(c.description_i18n, lang) };
}

/** Active home sections in their time window; product rails get their products resolved. */
export async function home(db: Db, lang: Lang, assetBase: string) {
  const sections = await db.execute<{ id: string; type: string; payload: Record<string, unknown> }>(sql`
    select id, type, payload from home_sections
    where active and (starts_at is null or starts_at <= now()) and (ends_at is null or ends_at > now())
    order by sort, id`);
  const rails: { query: CatalogQuery; payload: Record<string, unknown> }[] = [];
  const localized = sections.rows.map((s) => {
    const payload: Record<string, unknown> = { ...s.payload };
    for (const key of ['title', 'subtitle'] as const) {
      if (payload[key] && typeof payload[key] === 'object') payload[key] = shopLabel(payload[key] as I18nValue, lang);
    }
    if (s.type === 'product_rail') {
      const parsed = catalogQuerySchema.safeParse({ ...(payload.query as object), page: '1', pageSize: '12', lang });
      payload.products = [];
      if (parsed.success) rails.push({ query: parsed.data, payload });
    }
    return { id: s.id, type: s.type, payload };
  });
  const pages = await railPages(db, rails.map(({ query }) => query));
  rails.forEach(({ payload }, i) => {
    payload.products = pages[i]!.map((row) => toCard(row, lang, assetBase));
  });
  return localized;
}
