/** Drizzle may wrap PostgreSQL errors in one or more causes. Bound traversal for cyclic errors. */
export function postgresError(error: unknown): { code: string; constraint?: string } | undefined {
  let current = error;
  for (let depth = 0; depth < 8 && current && typeof current === 'object'; depth++) {
    const { code, constraint, cause } = current as { code?: unknown; constraint?: unknown; cause?: unknown };
    if (typeof code === 'string' && /^[A-Z0-9]{5}$/.test(code)) {
      return typeof constraint === 'string' ? { code, constraint } : { code };
    }
    current = cause;
  }
  return undefined;
}

export const isUniqueViolation = (error: unknown) => postgresError(error)?.code === '23505';
