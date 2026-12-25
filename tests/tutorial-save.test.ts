import { describe, expect, it } from 'vitest';
import { createTutorialSaver } from '../src/client/tutorial-save';
import { autoStep, readPendingStep, resumeStep, savePendingStep } from '../src/client/tutorial-view';

function memoryStorage() {
  const values = new Map<string, string>();
  return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, values };
}
const broken = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
/** 送りを手で終わらせる。 */
function harness() {
  const storage = memoryStorage(), sent: number[] = [], done: { resolve: () => void; reject: () => void }[] = [];
  const saver = createTutorialSaver((step) => new Promise<void>((resolve, reject) => {
    sent.push(step); done.push({ resolve, reject: () => reject(new Error('offline')) });
  }), storage);
  const finish = async (index: number, ok = true) => { done[index]![ok ? 'resolve' : 'reject'](); await settle(); };
  return { storage, sent, saver, finish, pending: (user = 'a') => readPendingStep(storage, user) };
}

describe('どこまで見たかを送る係', () => {
  it('1 件目が終わる前に 3 つ来たら、1 件目のあとに最後の番号だけ送る。成功したら控えが消える', async () => {
    const { saver, sent, finish, pending } = harness();
    for (const step of [1, 2, 3, 4]) saver.save('a', step);
    expect(sent).toEqual([1]);
    expect(pending()).toBe(4);
    await finish(0);
    expect(sent).toEqual([1, 4]);
    expect(pending()).toBe(4);
    await finish(1);
    expect(sent).toEqual([1, 4]);
    expect(pending()).toBeNull();
    saver.save('a', 5);
    expect(sent).toEqual([1, 4, 5]);
  });

  it('1 件目が失敗しても最後の番号を送る。最後が失敗したら控えは残る', async () => {
    const { saver, sent, finish, pending } = harness();
    for (const step of [1, 2, 3]) saver.save('a', step);
    await finish(0, false);
    expect(sent).toEqual([1, 3]);
    await finish(1, false);
    expect(pending()).toBe(3);
  });

  it('0 は待たずに送り、控えを消し、待っていた途中の番号は送らない', async () => {
    const { saver, sent, finish, pending } = harness();
    saver.save('a', 1); saver.save('a', 2); saver.save('a', 0);
    expect(sent).toEqual([1, 0]);
    expect(pending()).toBeNull();
    await finish(1, false);
    await finish(0);
    expect(sent).toEqual([1, 0]);
    expect(pending()).toBeNull();
  });

  it('人が替わったら前の人の番号を送らず、前の人の送りが終わっても次の人の控えに触らない', async () => {
    for (const change of ['logout', 'login'] as const) {
      const { saver, sent, finish, pending } = harness();
      saver.save('a', 1); saver.save('a', 2);
      if (change === 'logout') saver.setUser(null);
      saver.save('b', 3);
      expect(sent).toEqual([1, 3]);
      await finish(0);
      expect(sent).toEqual([1, 3]);
      expect(pending('a')).toBe(2);
      expect(pending('b')).toBe(3);
      await finish(1);
      expect(pending('b')).toBeNull();
    }
  });

  it('控えが使えなくても送る', async () => {
    const sent: number[] = [];
    const saver = createTutorialSaver(async (step) => { sent.push(step); }, broken);
    saver.save('a', 2);
    await settle();
    saver.save('a', 3);
    expect(sent).toEqual([2, 3]);
    expect(() => savePendingStep(broken, 'a', null)).not.toThrow();
    expect(readPendingStep(broken, 'a')).toBeNull();
  });
});

describe('始める番号', () => {
  const start = (saved: number | null, value?: string) => {
    const storage = memoryStorage();
    if (value !== undefined) storage.setItem('xandurbolte.tutorial-step.v1:a', value);
    const pending = resumeStep(storage, 'a', saved);
    return { step: autoStep(pending ?? saved, false), kept: storage.values.get('xandurbolte.tutorial-step.v1:a') };
  };

  it('サーバーが 1〜5 で控えがあれば、控えの番号から', () => {
    for (const saved of [1, 2, 3, 4, 5]) expect(start(saved, '4').step).toBe(4);
    expect(start(2).step).toBe(2);
  });

  it('サーバーが 0 か null なら控えは使わず消す', () => {
    for (const saved of [0, null]) expect(start(saved, '3')).toEqual({ step: null, kept: '' });
  });

  it('おかしい控えはサーバーの番号から', () => {
    for (const value of ['9', '0', '6', 'x', '', '1.5', ' 2']) expect(start(2, value).step).toBe(2);
  });
});
