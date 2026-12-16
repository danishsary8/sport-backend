import { pipeline } from 'node:stream/promises';
import { sql, type SQL } from 'drizzle-orm';
import type { Response } from 'express';
import type { Db } from '../../db/client.js';
import { AppError } from '../../lib/errors.js';
import { cell } from './productsCsv.js';

const line = (values: string[]) => values.map((value) => cell(value)).join(',') + '\r\n';

/** Fetch one batch at a time from a consistent snapshot. The transaction closes
 * the cursor on success, disconnect or timeout. Check any limit before writing. */
export async function exportCsv<Row extends Record<string, unknown>>(db: Db, res: Response, options: {
  query: SQL;
  filename: string;
  header: string[];
  values: (row: Row) => string[];
  maxRows?: number;
}) {
  const { query, filename, header, values, maxRows } = options;
  const source = maxRows === undefined ? query : sql`
    select limited.*, count(*) over () as export_count
    from (${query} limit ${maxRows + 1}) limited`;
  await db.transaction(async (tx) => {
    await tx.execute(sql`declare csv_rows no scroll cursor for ${source}`);
    const fetchBatch = () => tx.execute<Row & { export_count?: string }>(sql`fetch forward 500 from csv_rows`);
    const first = await fetchBatch();
    if (maxRows !== undefined && Number(first.rows[0]?.export_count ?? 0) > maxRows) {
      throw new AppError('too_large', 413, 'Pick a shorter date range');
    }
    if (res.destroyed) return;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.attachment(filename);
    async function* lines() {
      yield '\uFEFF' + line(header);
      let batch = first;
      while (batch.rows.length) {
        for (const row of batch.rows) yield line(values(row as Row));
        batch = await fetchBatch();
      }
    }
    await pipeline(lines(), res, { signal: AbortSignal.timeout(120_000) });
  }, { accessMode: 'read only' });
}
