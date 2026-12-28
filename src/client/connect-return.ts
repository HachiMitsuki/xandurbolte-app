import { setupStorage } from './setup-view';

// パソコン版の「セットアップを始める」は、アプリの中の別のページへ移り、終わるとサーバーの「/」（# なし）に戻される。
// そのままでは今日のToDo が開き、つながったのか分からないので、出る前に「どのゴールへ戻るか」を控えておく。

type Store = ReturnType<typeof setupStorage>;
const key = 'xandurbolte.connect-return.v1';
const validMinutes = 60;
const idShape = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function markConnectReturn(storage: Store, goalId: string, now: Date): void {
  try { storage?.setItem(key, JSON.stringify({ goal: goalId, at: now.toISOString() })); } catch { /* 控えられなくても、つなぐ操作は止めない */ }
}

/**
 * パソコン版の署名の画面へ移る前に控える。署名のあとも「/」に戻されるので、控えないと今日のToDo が開き、
 * セットアップの最後の「つながりました」が見えない。ゴールの画面のほかで押したときは、今までどおり。
 */
export function markSigningReturn(storage: Store, hash: string, now: Date): void {
  const goal = /^#\/goals\/([^/]+)$/.exec(hash)?.[1];
  if (goal && idShape.test(goal)) markConnectReturn(storage, goal, now);
}

/** 控えがあれば消して、戻るゴールの ID を返す（1 回だけ・60 分まで）。 */
export function takeConnectReturn(storage: Store, now: Date): string | null {
  try {
    const text = storage?.getItem(key);
    if (!text) return null;
    storage!.setItem(key, '');
    const { goal, at } = JSON.parse(text) as { goal?: unknown; at?: unknown };
    if (typeof goal !== 'string' || !idShape.test(goal) || typeof at !== 'string') return null;
    const age = now.getTime() - Date.parse(at);
    return age >= 0 && age <= validMinutes * 60_000 ? goal : null;
  } catch { return null; }
}
