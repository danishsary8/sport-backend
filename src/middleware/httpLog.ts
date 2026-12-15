import type { Request, RequestHandler } from 'express';
import type { IncomingMessage } from 'node:http';
import type { Database } from '../db/client.js';
import { pinoHttp } from 'pino-http';
import type { Logger } from '../lib/logger.js';

const QUIET_PATHS = new Set(['/health', '/ready', '/health/signup']);

/**
 * One access line per request. Server errors are logged as `warn` here because errorHandler already
 * logs the error itself once at `error`. Platform probes are not logged at all.
 */
export function httpLogger(logger: Logger, pool: Pick<Database['pool'], 'waitingCount' | 'totalCount' | 'idleCount'>): RequestHandler {
  const metrics = (req: IncomingMessage, fields: { responseTime: number; res: { statusCode: number } }) => {
    const route = (req as Request).route?.path;
    return {
      responseTime: fields.responseTime,
      res: { statusCode: fields.res.statusCode },
      route: typeof route === 'string' ? route : 'unmatched',
      slow: fields.responseTime >= 500,
      dbWaiting: pool.waitingCount,
      dbInUse: pool.totalCount - pool.idleCount,
    };
  };
  return pinoHttp({
    logger,
    genReqId: (req) => (req as Request).id,
    autoLogging: { ignore: (req) => QUIET_PATHS.has((req.url ?? '').split('?')[0] ?? '') },
    customLogLevel: (_req, res) => (res.statusCode >= 500 ? 'warn' : 'info'),
    customAttributeKeys: { err: 'unusedErr' },
    // Never serialize query text, tokens, order identifiers or raw headers.
    wrapSerializers: false,
    serializers: {
      req: (req) => ({ id: req.id, method: req.method }),
      res: (res) => ({ statusCode: res.statusCode }),
      unusedErr: () => undefined,
    },
    customSuccessObject: (req, _res, fields) => metrics(req, fields),
    customErrorObject: (req, _res, _err, fields) => metrics(req, fields),
  });
}
