/** 初めて開いたときの「Claude とつなぐ」流れの記憶。窓口は増やさず、端末の localStorage だけに置く。 */
export type SetupState = 'connected' | 'later';
type SetupStorage = Pick<Storage, 'getItem' | 'setItem'> | null;
const storageKey = (userId: string) => `xandurbolte.setup.v1:${userId}`;

/** localStorage 自体を取得できない端末でも、画面を止めない。 */
export function setupStorage(): SetupStorage {
  try { return window.localStorage; } catch { return null; }
}

export function readSetup(storage: SetupStorage, userId: string): SetupState | null {
  try {
    const value = storage?.getItem(storageKey(userId)) ?? null;
    return value === 'connected' || value === 'later' ? value : null;
  } catch { return null; }
}

export function saveSetup(storage: SetupStorage, userId: string, state: SetupState): void {
  try { storage?.setItem(storageKey(userId), state); } catch { /* 記憶できなくても画面は止めない */ }
}

/**
 * 鍵の一覧を読みに行くか。済み・あとで、の記憶がある端末と、招待から参加している途中は読まない。
 * 記憶が読めない端末では毎回読みに行くが、鍵の一覧は自分の鍵の数だけの軽い読み取り。
 */
export const shouldCheckSetup = (state: SetupState | null, joining: boolean) => state === null && !joining;

/** 鍵がまだ 1 本も無い人にだけ、流れを出す。 */
export const shouldOfferSetup = (keyCount: number) => keyCount === 0;
