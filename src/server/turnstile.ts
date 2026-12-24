export function turnstileKeys(env?: { TURNSTILE_SITE_KEY?: string; TURNSTILE_SECRET_KEY?: string }) {
  const siteKey = env?.TURNSTILE_SITE_KEY?.trim();
  const secretKey = env?.TURNSTILE_SECRET_KEY?.trim();
  return siteKey && secretKey ? { siteKey, secretKey } : null;
}

function unavailable(codes: string[] = []) {
  console.error('Turnstile の確認ができませんでした。', codes);
  return 'unavailable' as const;
}

export async function verifyTurnstile({ secretKey, token, ip, hostname, fetch: request }: {
  secretKey: string; token: unknown; ip?: string; hostname: string; fetch: typeof fetch;
}): Promise<'ok' | 'rejected' | 'unavailable'> {
  if (typeof token !== 'string' || token.length > 2048 || !token.trim()) return 'rejected';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    // Workers の fetch はオブジェクトに結び付けずに呼ぶ。
    const response = await request('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: secretKey, response: token, remoteip: ip || undefined }),
      signal: controller.signal,
    });
    const result = await response.json() as Record<string, unknown>;
    const errors = result?.['error-codes'];
    const codes = Array.isArray(errors) ? errors.filter((code): code is string =>
      typeof code === 'string' && /^[a-z-]+$/.test(code)) : [];
    if (!response.ok || typeof result?.success !== 'boolean' ||
        codes.some((code) => ['internal-error', 'invalid-input-secret', 'missing-input-secret'].includes(code))) {
      return unavailable(codes.filter((code) => code !== token && code !== secretKey));
    }
    if (!result.success) return 'rejected';
    // 公式の試験用の鍵では hostname が example.com に固定され、action も返らない。
    if (!/^[123]x0{31}AA$/.test(secretKey) && (result.hostname !== hostname || result.action !== 'signup')) {
      return 'rejected';
    }
    return 'ok';
  } catch {
    return unavailable();
  } finally {
    clearTimeout(timer);
  }
}
