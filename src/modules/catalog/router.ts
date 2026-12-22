import { Router, type Request, type Response } from 'express';
import type { AppContext } from '../../context.js';
import { validate } from '../../middleware/validate.js';
import { z } from 'zod';
import { AppError } from '../../lib/errors.js';
import { collectionInfo, home, menu, suggest } from './browse.js';
import { productDetail } from './detail.js';
import { buildFacets } from './facets.js';
import { langSchema, type Lang } from './i18n.js';
import { catalogQuerySchema, listProducts, resolveFilters, type CatalogQuery } from './listing.js';
import { toCard } from './view.js';
import { loadRules } from '../pricing/context.js';
import { FONT_IDS, PATCH_IDS, type FontId, type PatchId } from '../pricing/print.js';

const PATCH_LABELS: Record<PatchId, string> = {
  none: 'No patch',
  ucl: 'Champions League',
  cpl: 'Cambodian Premier League',
  aff: 'AFF Championship',
  champions: 'Champions badge',
  'f1-paddock': 'F1 paddock',
};
const FONT_LABELS: Record<FontId, string> = { 'pro-condensed': 'Pro condensed', 'classic-block': 'Classic block', 'motorsport-aero': 'Motorsport aero' };

/**
 * Browsers keep catalog responses but check back every time (a cheap 304 via the ETag when nothing
 * changed), so an admin's edit — a new photo, price or name — shows on the very next page view.
 */
export const PUBLIC_CACHE = 'public, no-cache';

// Share only concurrent public reads. Never retain a result after an edit or a failed query.
export function shareCatalogRead<T, K = Lang>(read: (key: K) => Promise<T>) {
  const pending = new Map<string, Promise<T>>();
  return (input: K): Promise<T> => {
    const key = JSON.stringify(input);
    const current = pending.get(key);
    if (current) return current;
    const result = read(input).finally(() => pending.delete(key));
    pending.set(key, result);
    return result;
  };
}

// Only successful anonymous browse pages may be shared at the storefront edge.
// Keep browser revalidation and live detail, cart and checkout reads.
function browseHeaders(res: Response, start: number) {
  res.setHeader('Server-Timing', `catalog;dur=${(performance.now() - start).toFixed(1)}`);
  res.setHeader('Cache-Control', PUBLIC_CACHE);
  res.setHeader('Vercel-CDN-Cache-Control', 'public, s-maxage=15');
}

export function catalogRouter(ctx: AppContext): Router {
  const router = Router();
  const { db } = ctx.database;

  const readListing = shareCatalogRead(async (query: CatalogQuery) => {
    const filters = await resolveFilters(db, query);
    const { rows, total } = await listProducts(db, filters, query);
    return {
      products: rows.map((r) => toCard(r, query.lang, ctx.config.assetBaseUrl)),
      total,
      page: query.page,
      pageSize: query.pageSize,
    };
  });

  async function listing(req: Request, res: Response): Promise<void> {
    const start = performance.now();
    const result = await readListing(req.query as unknown as CatalogQuery);
    // Distinguish catalog work from wake-up, proxy and network time.
    if (req.path === '/catalog/products' && !(req.query as unknown as CatalogQuery).q) browseHeaders(res, start);
    else res.setHeader('Cache-Control', PUBLIC_CACHE);
    res.json(result);
  }

  router.get('/catalog/products', validate({ query: catalogQuerySchema }), listing);

  // The search results page: the listing for a query (relevance first), with the same filters.
  router.get(
    '/search',
    validate({ query: catalogQuerySchema }),
    (req, _res, next) => {
      const q = (req.query as unknown as CatalogQuery).q;
      if (!q || q.length < 2) throw new AppError('validation_failed', 400, 'Validation failed', [{ path: 'q', message: 'Type at least 2 characters' }]);
      next();
    },
    listing,
  );

  const readFilters = shareCatalogRead(async (query: CatalogQuery) => {
    const filters = await resolveFilters(db, query);
    return buildFacets(db, filters, query.lang);
  });

  router.get('/catalog/filters', validate({ query: catalogQuerySchema }), async (req, res) => {
    const result = await readFilters(req.query as unknown as CatalogQuery);
    res.setHeader('Cache-Control', PUBLIC_CACHE);
    res.json(result);
  });

  const langQuery = z.object({ lang: langSchema });
  const lang = (q: unknown) => (q as { lang: Lang }).lang;

  const readProduct = shareCatalogRead(async ({ slug, language }: { slug: string; language: Lang }) =>
    productDetail(db, slug, language, ctx.config.assetBaseUrl));
  const readSuggestions = shareCatalogRead(async ({ q, language }: { q: string; language: Lang }) =>
    suggest(db, q, language, ctx.config.assetBaseUrl));

  router.get('/catalog/products/:slug', validate({ query: langQuery }), async (req, res) => {
    const product = await readProduct({ slug: String(req.params.slug), language: lang(req.query) });
    res.setHeader('Cache-Control', PUBLIC_CACHE);
    res.json({ product });
  });

  router.get(
    '/search/suggest',
    validate({ query: z.object({ q: z.string().trim().min(2).max(60), lang: langSchema }) }),
    async (req, res) => {
      const { q } = req.query as unknown as { q: string };
      const result = await readSuggestions({ q, language: lang(req.query) });
      res.setHeader('Cache-Control', PUBLIC_CACHE);
      res.json(result);
    },
  );

  router.get('/catalog/print-options', async (_req, res) => {
    const fees = (await loadRules(db)).printFees;
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.json({
      baseCents: fees.baseCents,
      patches: PATCH_IDS.map((id) => ({ id, label: PATCH_LABELS[id], feeCents: fees.patches[id] ?? 0 })),
      fonts: FONT_IDS.map((id) => ({ id, label: FONT_LABELS[id] })),
      nameMaxLength: 14,
      numberMin: 1,
      numberMax: 99,
    });
  });

  const readMenu = shareCatalogRead(async (language) => menu(db, language));
  const readHome = shareCatalogRead(async (language) => home(db, language, ctx.config.assetBaseUrl));

  router.get('/catalog/menu', validate({ query: langQuery }), async (req, res) => {
    const result = await readMenu(lang(req.query));
    res.setHeader('Cache-Control', PUBLIC_CACHE);
    res.json(result);
  });

  router.get('/catalog/collections/:slug', validate({ query: langQuery }), async (req, res) => {
    const collection = await collectionInfo(db, String(req.params.slug), lang(req.query));
    res.setHeader('Cache-Control', PUBLIC_CACHE);
    res.json({ collection });
  });

  router.get('/catalog/home', validate({ query: langQuery }), async (req, res) => {
    const start = performance.now();
    const sections = await readHome(lang(req.query));
    browseHeaders(res, start);
    res.json({ sections });
  });

  return router;
}
