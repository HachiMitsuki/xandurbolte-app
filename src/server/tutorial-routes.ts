import { Hono } from 'hono';
import { tutorialSteps } from '../shared/tutorial';
import type { AppEnv } from './app';
import { readBody } from './passkey-routes';
import { sessionAuthentication } from './session-auth';

/** 使い方のチュートリアルを、どこまで見たか。印は人ごとに 1 つなので、別の端末でも出し直さない。 */
export function createTutorialRoutes(now: () => Date) {
  const app = new Hono<AppEnv>();
  const authenticate = sessionAuthentication(now);
  app.use('/tutorial', async (c, next) => {
    if (c.req.header('Authorization') !== undefined) return c.json({ error: 'ログインした画面から操作してください。' }, 401);
    return authenticate(c, next);
  });
  app.post('/tutorial', async (c) => {
    const step = (await readBody(c, ['step']))?.step;
    if (typeof step !== 'number' || !Number.isInteger(step) || step < 0 || step > tutorialSteps) {
      return c.json({ error: '送られた内容が正しくありません。' }, 400);
    }
    await c.get('stores').users.saveTutorialStep(c.get('goalUser')!.id, step);
    return c.body(null, 204);
  });
  return app;
}
