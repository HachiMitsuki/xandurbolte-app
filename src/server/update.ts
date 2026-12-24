import { Hono } from 'hono';
import packageInfo from '../../package.json';
import type { AppEnv, Bindings } from './app';
import { sessionAuthentication } from './session-auth';
import { canUpdate } from './access';

const unavailable = 'GitHub につながりませんでした。しばらくしてからもう一度お試しください。';

function updateRepository(env: Bindings): string | null {
  const url = env.UPDATE_REPO_URL ?? '';
  const match = /^https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)\/?$/.exec(url);
  // $ は末尾の改行にも一致するので、住所全体が一致したかも確かめる。
  return env.UPDATE_GITHUB_TOKEN && match?.[0] === url ? match[1]! : null;
}

/** 合わせる枝。環境変数 UPDATE_BRANCH（既定 release）。形が不正なら release。 */
function updateBranch(env: Bindings): string {
  const value = env.UPDATE_BRANCH ?? 'release';
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value) && !value.includes('..') ? value : 'release';
}

export function createUpdateRoutes(now: () => Date, fetcher: typeof fetch) {
  const app = new Hono<AppEnv>();
  app.use('*', sessionAuthentication(now));

  app.get('/status', (c) => c.json({
    version: packageInfo.version,
    can_update: canUpdate(c.env, c.get('goalUser')!.email) && updateRepository(c.env) !== null,
  }));

  app.post('/apply', async (c) => {
    // 許可リストがあるときと登録を開いたときは、一覧の人だけが新しい版にできる（GitHub の鍵は持ち主の物）。
    if (!canUpdate(c.env, c.get('goalUser')!.email)) return c.json({ error: '新しい版にできるのは、持ち主が許可した人だけです。' }, 403);
    const repository = updateRepository(c.env);
    const branch = updateBranch(c.env);
    if (!repository) return c.json({ error: '1 押しの更新は設定されていません。' }, 409);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    try {
      const response = await fetcher(`https://api.github.com/repos/${repository}/merge-upstream`, {
        method: 'POST', redirect: 'manual', signal: controller.signal,
        headers: {
          Authorization: `Bearer ${c.env.UPDATE_GITHUB_TOKEN}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'xandurbolte-update',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ branch }),
      });
      // Workers が対応する manual で転送を止め、Authorization を転送先へ送らない。
      if (response.status >= 300 && response.status < 400) return c.json({ error: unavailable }, 502);
      if (response.status === 200) {
        const data: unknown = await response.json();
        const mergeType = data && typeof data === 'object' && 'merge_type' in data ? data.merge_type : undefined;
        return c.json({ result: mergeType === 'none' ? 'already' : 'started' });
      }
      if (response.status === 409) return c.json({ error: '写しに自分の直しがあり、自動で合わせられません。GitHub の写しの画面で「Sync fork」を押し、案内に従ってください。' }, 409);
      if (response.status === 422) return c.json({ error: 'GitHub で写しを合わせられませんでした（配る版の枝 release が無いなど）。GitHub の写しの画面で確かめてください。' }, 502);
      if ([401, 403, 404].includes(response.status)) return c.json({ error: 'GitHub の鍵が使えません（期限切れ・権限が足りない・写しの住所が違う）。UPDATING.md の手順で鍵を作り直してください。' }, 502);
      return c.json({ error: unavailable }, 502);
    } catch {
      // 例外・GitHub の本文には秘密が含まれ得る。返事にも console にも渡さない。
      return c.json({ error: unavailable }, 502);
    } finally { clearTimeout(timeout); }
  });
  return app;
}
