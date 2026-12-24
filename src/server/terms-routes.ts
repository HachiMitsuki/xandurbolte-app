import { Hono } from 'hono';
import { termsVersion } from '../shared/terms';
import { adminViewUserId, isSignupOpen } from './access';
import type { AppEnv } from './app';
import { readBody } from './passkey-routes';
import { sessionAuthentication } from './session-auth';

export function createTermsRoutes(now: () => Date) {
  const app = new Hono<AppEnv>();
  const authenticate = sessionAuthentication(now);
  app.use('/terms-notice', async (c, next) => {
    if (c.req.header('Authorization') !== undefined) return c.json({ error: 'ログインした画面から操作してください。' }, 401);
    return authenticate(c, next);
  });
  app.get('/terms-notice', async (c) => {
    const origin = c.req.header('Origin');
    if (origin !== undefined && origin !== new URL(c.req.url).origin) return c.json({ error: 'この送信元からの操作は許可されていません。' }, 403);
    const enabled = isSignupOpen(c.env) || adminViewUserId(c.env) !== null;
    const show = enabled && await c.get('stores').terms.consentedAt(c.get('goalUser')!.id, termsVersion) === null;
    return c.json({ show, version: termsVersion });
  });
  app.post('/terms-notice', async (c) => {
    const data = await readBody(c, ['version']);
    if (!data || typeof data.version !== 'string') return c.json({ error: '送られた内容が正しくありません。' }, 400);
    if (data.version !== termsVersion) return c.json({ error: '規約が新しくなっています。画面を開き直してください。' }, 409);
    const consented_at = await c.get('stores').terms.consent(c.get('goalUser')!.id, termsVersion, now().toISOString(), 'notice');
    return c.json({ consented_at });
  });
  return app;
}
