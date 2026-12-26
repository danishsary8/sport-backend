import { Router } from 'express';
import { z } from 'zod';
import type { AppContext } from '../../../context.js';
import { requireRole } from '../../../middleware/auth.js';
import { validate } from '../../../middleware/validate.js';
import { createSystemHealth } from './service.js';
import {
  buildConnectionLogsCsv,
  buildConnectionLogsCsvFilename,
  DEFAULT_LATENCY_ALERT_THRESHOLD_MS,
  getRecentConnectionAttemptLogs,
  sanitizeLatencyThresholdMs,
} from '../../../contracts/health.js';

/** Admin-only monitoring. The public probes stay at GET /health and GET /ready (no details). */
export function systemHealthRouter(ctx: AppContext): Router {
  const router = Router();
  const health = createSystemHealth(ctx.database.pool);
  const admin = [...ctx.member, requireRole('admin')];

  router.use('/admin/system-health', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  router.get('/admin/system-health', ...admin, async (_req, res) => {
    const snapshot = await health.snapshot();
    res.status(snapshot.overallStatus === 'operational' ? 200 : 503).json(snapshot);
  });

  router.get(
    '/admin/system-health/metrics',
    ...admin,
    validate({ query: z.object({ limit: z.string().max(6).optional(), thresholdMs: z.string().max(6).optional(), probe: z.enum(['true', 'false', '1', '0']).optional() }) }),
    async (req, res) => {
      const q = req.query as { limit?: string; thresholdMs?: string; probe?: string };
      res.json(await health.metrics({ limit: q.limit, thresholdMs: q.thresholdMs, probe: q.probe !== 'false' && q.probe !== '0' }));
    },
  );

  router.get('/admin/system-health/logs.csv', ...admin, validate({ query: z.object({ thresholdMs: z.string().max(6).optional() }) }), async (req, res) => {
    const thresholdMs = sanitizeLatencyThresholdMs((req.query as { thresholdMs?: string }).thresholdMs, DEFAULT_LATENCY_ALERT_THRESHOLD_MS);
    const snapshot = await health.snapshot();
    const csv = buildConnectionLogsCsv(getRecentConnectionAttemptLogs(snapshot.recentChecks, 20), thresholdMs);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${buildConnectionLogsCsvFilename(new Date())}"`);
    res.send(`\uFEFF${csv}`);
  });

  // Bounded, anonymous, best-effort browser reports. Never used for billing or access decisions.
  const load = z.object({
    page: z.enum(['home', 'products', 'product']), lang: z.enum(['en', 'km']),
    ms: z.number().int().min(0).max(600000), retries: z.number().int().min(0).max(20), failed: z.boolean(),
  }).strict();
  const samples: (z.infer<typeof load> & { at: number })[] = [];
  router.post('/storefront/load', ctx.routeLimit('storefront-load', 30), validate({ body: load }), (req, res) => {
    samples.push({ ...req.body, at: Date.now() });
    if (samples.length > 2000) samples.shift();
    res.sendStatus(204);
  });
  router.get('/admin/system-health/storefront', ...admin, (_req, res) => {
    const groups = new Map<string, typeof samples>();
    const start = Date.now() - 3600000;
    for (const sample of samples) {
      if (sample.at < start) continue;
      const key = sample.page + sample.lang;
      const group = groups.get(key) ?? [];
      group.push(sample);
      groups.set(key, group);
    }
    const rows = Array.from(groups.values(), group => {
      const times = group.filter(s => !s.failed).map(s => s.ms).sort((a,b) => a - b);
      const { page, lang } = group[0]!;
      return { page, lang, visits: group.length, failures: group.length - times.length,
        retried: group.filter(s => s.retries > 0).length, p95: times[Math.ceil(times.length * 0.95) - 1] ?? null };
    });
    res.json({ rows });
  });

  return router;
}
