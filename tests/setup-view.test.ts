import { describe, expect, it } from 'vitest';
import { readSetup, saveSetup, shouldCheckSetup, shouldOfferSetup } from '../src/client/setup-view';
import { mcpAddCommand } from '../src/client/ai-view';

function memoryStorage() {
  const values = new Map<string, string>();
  return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, values };
}

describe('初めて開いたときの「Claude とつなぐ」流れ', () => {
  it('記憶が無く、招待から参加している途中でなければ、鍵の一覧を確かめる', () => {
    expect(shouldCheckSetup(null, false)).toBe(true);
    expect(shouldCheckSetup(null, true)).toBe(false);
    expect(shouldCheckSetup('connected', false)).toBe(false);
    expect(shouldCheckSetup('later', false)).toBe(false);
  });
  it('鍵が 1 本も無い人にだけ流れを出す', () => {
    expect(shouldOfferSetup(0)).toBe(true);
    expect(shouldOfferSetup(1)).toBe(false);
  });
  it('記憶は人ごとに分け、知らない値は無いものとして扱う', () => {
    const storage = memoryStorage();
    saveSetup(storage, 'user-a', 'later');
    expect(readSetup(storage, 'user-a')).toBe('later');
    expect(readSetup(storage, 'user-b')).toBeNull();
    saveSetup(storage, 'user-a', 'connected');
    expect(readSetup(storage, 'user-a')).toBe('connected');
    storage.values.set('xandurbolte.setup.v1:user-c', 'なにか');
    expect(readSetup(storage, 'user-c')).toBeNull();
  });
  it('localStorage が使えない・例外を出す端末でも止まらない', () => {
    expect(readSetup(null, 'user-a')).toBeNull();
    expect(() => saveSetup(null, 'user-a', 'later')).not.toThrow();
    const broken = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
    expect(readSetup(broken, 'user-a')).toBeNull();
    expect(() => saveSetup(broken, 'user-a', 'connected')).not.toThrow();
  });
  it('Claude Code に打つ 1 行は、AI の口の画面と同じ形', () => {
    expect(mcpAddCommand('https://example.test', 'xbk_test'))
      .toBe('claude mcp add --scope user --transport http xandurbolte https://example.test/mcp --header "Authorization: Bearer xbk_test"');
  });
});
