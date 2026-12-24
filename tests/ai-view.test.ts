import { describe, expect, it } from 'vitest';
import { aiTimeLabel, keyExpiryLabel, keyNotice, keyScopeLabel, lastUsedLabel } from '../src/client/ai-view';

it('鍵の権限と期限を表示する', () => {
  expect(keyScopeLabel(0)).toBe('読み書きだけ');
  expect(keyScopeLabel(1)).toBe('依頼も出せる');
  expect(keyNotice(0)).toBe('鍵を持つ AI は、あなたのゴールを読み書きできます。');
  expect(keyNotice(1)).toContain('つないだパソコンに依頼も出せます。');
  const now = new Date(2026, 10, 2, 10);
  expect(keyExpiryLabel(null, now)).toBe('期限なし');
  expect(keyExpiryLabel(now.toISOString(), now)).toBe('期限切れ');
  expect(keyExpiryLabel(new Date(+now + 1).toISOString(), now)).toBe('2026/11/2');
});

describe('AIの日時表示', () => {
  it('未使用と分・時・日の境界を表示し、時計のずれでは負数にしない', () => {
    const now = new Date('2026-11-02T12:00:00Z');
    expect(lastUsedLabel(null, now)).toBe('まだ使っていません');
    for (const [minutes, label] of [[-1, 'たった今'], [0, 'たった今'], [5, '5 分前'], [60, '1 時間前'], [1440, '1 日前']] as const) {
      expect(lastUsedLabel(new Date(now.getTime() - minutes * 60_000).toISOString(), now)).toBe(label);
    }
  });
  it('端末の今日なら時刻、別の日なら日付も付ける', () => {
    const now = new Date(2026, 10, 2, 10, 0);
    expect(aiTimeLabel(new Date(2026, 10, 2, 9, 5).toISOString(), now)).toBe('09:05');
    expect(aiTimeLabel(new Date(2026, 10, 1, 23, 59).toISOString(), now)).toBe('2026-11-01 23:59');
  });
});
