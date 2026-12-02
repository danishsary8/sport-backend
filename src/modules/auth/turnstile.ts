/** Cloudflare Turnstile server-side check: https://developers.cloudflare.com/turnstile/get-started/server-side-validation/ */
export const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

export interface TurnstileResult {
  ok: boolean;
  /** Cloudflare's error codes, e.g. "timeout-or-duplicate" (a token works once) or "invalid-input-response". */
  codes: string[];
}

export async function verifyTurnstile(opts: {
  secret: string;
  token: string;
  ip?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<TurnstileResult> {
  const { secret, token, ip, fetchImpl = fetch, timeoutMs = 5000 } = opts;
  const form = new URLSearchParams({ secret, response: token });
  if (ip) form.set('remoteip', ip);
  try {
    const res = await fetchImpl(SITEVERIFY_URL, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { ok: false, codes: [`http-${res.status}`] };
    const body = (await res.json()) as { success?: unknown; 'error-codes'?: unknown };
    const codes = Array.isArray(body['error-codes']) ? body['error-codes'].map(String) : [];
    return { ok: body.success === true, codes };
  } catch {
    // Cloudflare unreachable: fail closed, the person can try again.
    return { ok: false, codes: ['unreachable'] };
  }
}
