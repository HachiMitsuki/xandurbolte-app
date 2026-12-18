interface Env {
  PUSH_TICK_URL: string;
  PUSH_TICK_SECRET: string;
}

export default {
  async scheduled(_controller: unknown, env: Env): Promise<void> {
    if (!env.PUSH_TICK_SECRET?.trim() || !env.PUSH_TICK_URL?.startsWith('https://')) {
      throw new Error('通知の見回りの設定がありません。');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const response = await fetch(env.PUSH_TICK_URL, {
        method: 'POST', redirect: 'manual', signal: controller.signal,
        headers: { Authorization: `Bearer ${env.PUSH_TICK_SECRET}`, 'Content-Type': 'application/json' },
        body: '{}',
      });
      if (!response.ok) throw new Error();
    } catch {
      // Workers の実行履歴には決まった文だけを残す。
      throw new Error('通知の見回りに失敗しました。');
    } finally { clearTimeout(timer); }
  },
};
