import type { RequestHandler } from 'express';
import type { Db } from '../db/client.js';
import { auditLog } from '../db/schema/index.js';
import type { Logger } from '../lib/logger.js';

const WRITE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const SECRET = /pass|token|secret|apikey|api_key|otp|code$/i;
const MAX_JSON = 4000;

/** A copy of the request body that is safe to keep: secrets masked, files summarised, long values cut. */
export function redactBody(body: unknown, depth = 0): unknown {
  if (body === undefined || body === null) return null;
  if (Buffer.isBuffer(body)) return { file: `${body.length} bytes` };
  if (typeof body === 'string') return body.length > 300 ? `${body.slice(0, 300)}… (${body.length} characters)` : body;
  if (typeof body !== 'object') return body;
  if (depth > 5) return '…';
  if (Array.isArray(body)) {
    const items = body.slice(0, 50).map((v) => redactBody(v, depth + 1));
    return body.length > 50 ? [...items, `… ${body.length - 50} more`] : items;
  }
  return Object.fromEntries(Object.entries(body as Record<string, unknown>).map(([k, v]) => [k, SECRET.test(k) ? '••••' : redactBody(v, depth + 1)]));
}

/**
 * Records every signed-in write to /admin/* after it finishes (success or not), for the Activity page.
 * Never blocks or fails the request: a failed insert is only logged.
 */
export function auditTrail(db: Db, logger: Logger): RequestHandler {
  return (req, res, next) => {
    if (!WRITE.has(req.method) || !req.path.startsWith('/admin/')) return next();
    res.on('finish', () => {
      const user = req.user;
      if (!user || res.statusCode === 401) return;
      let body = redactBody(req.body);
      const json = JSON.stringify(body ?? null);
      if (json.length > MAX_JSON) body = { truncated: true, preview: json.slice(0, MAX_JSON) };
      db.insert(auditLog)
        .values({ actorId: user.id, actorRole: user.role, method: req.method, path: req.baseUrl + req.path, status: res.statusCode, body })
        .catch((err: unknown) => logger.warn({ err }, 'Could not record admin activity'));
    });
    next();
  };
}
