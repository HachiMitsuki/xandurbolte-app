import { afterEach, describe, expect, it, vi } from 'vitest';
import { androidBridgeName } from '../src/shared/push';
import { androidBridge, androidSigning, parseOpenTarget, targetHash } from '../src/client/android-push';
import { signingHint } from '../src/client/desktop-signing';
import { requestFocus, setRequestFocus, subscribeRequestFocus } from '../src/client/request-focus';

const goal_id = '12345678-1234-1234-1234-123456789abc';
const request_id = 'ABCDEF00-abcd-1234-abcd-123456789012';
const target = { goal_id, request_id, team_id: '', seq: '' };

afterEach(() => {
  setRequestFocus(null);
  vi.unstubAllGlobals();
});

describe('通知から開く先', () => {
  it('余分な項目を捨て、空の番号も受け取る', () => {
    expect(parseOpenTarget(JSON.stringify({ ...target, extra: true }))).toEqual(target);
  });
  it('グループと15桁の番号', () => {
    const data = { ...target, team_id: goal_id, seq: '123456789012345' };
    expect(parseOpenTarget(JSON.stringify(data))).toEqual(data);
  });
  it.each([{ goal_id: 'x' }, { request_id: null }, { team_id: 'x' }, { team_id: null },
    { seq: 1 }, { seq: '-1' }, { seq: '1234567890123456' }, { seq: '1a' }])('不正な値 %j', (invalid) => {
    expect(parseOpenTarget(JSON.stringify({ ...target, ...invalid }))).toBeNull();
  });
  it('JSON でない', () => { expect(parseOpenTarget('{')).toBeNull(); });
  it('個人とグループの住所', () => {
    expect(targetHash(target)).toBe(`#/goals/${goal_id}`);
    expect(targetHash({ ...target, team_id: request_id })).toBe(`#/teams/${request_id}/goals/${goal_id}`);
  });
});

it('窓口がない、または一部だけなら使わない', () => {
  vi.stubGlobal('window', {});
  expect(androidBridge()).toBeNull();
  vi.stubGlobal('window', { [androidBridgeName]: { pushToken: () => '' } });
  expect(androidBridge()).toBeNull();
});

it('Android 側が例外を出しても画面は使える', () => {
  const fail = () => { throw Error(); };
  vi.stubGlobal('window', { [androidBridgeName]: {
    pushToken: fail, pushConfigured: fail, notificationsEnabled: fail,
    requestNotificationPermission: fail, openNotificationSettings: fail, takeOpenTarget: fail,
  } });
  const bridge = androidBridge()!;
  expect(bridge.pushToken()).toBe('');
  expect(bridge.takeOpenTarget()).toBe('');
  expect(bridge.notificationsEnabled()).toBe(false);
  bridge.requestNotificationPermission();
  bridge.openNotificationSettings();
});

describe('Android 版の署名の窓口', () => {
  it('署名に対応していない版・ほかの環境では使わない', () => {
    vi.stubGlobal('window', {});
    expect(androidSigning()).toBeNull();
    // 通知だけの古い版（署名の 3 つが無い・一部だけ）。
    vi.stubGlobal('window', { [androidBridgeName]: { pushToken: () => '', signingState: () => 'ready' } });
    expect(androidSigning()).toBeNull();
    vi.stubGlobal('window', { [androidBridgeName]: { signingState: () => 'ready', openSign: () => {}, openSigner: 'x' } });
    expect(androidSigning()).toBeNull();
  });

  it('様子は 3 つだけ・知らない答えと例外は「できない」', () => {
    const answers: unknown[] = ['ready', 'nokey', 'unavailable', 'READY', '', null, 1];
    const expected = ['ready', 'nokey', 'unavailable', 'unavailable', 'unavailable', 'unavailable', 'unavailable'];
    for (const [index, answer] of answers.entries()) {
      vi.stubGlobal('window', { [androidBridgeName]: { signingState: () => answer, openSign: () => {}, openSigner: () => {} } });
      expect(androidSigning()!.signingState()).toBe(expected[index]);
    }
    const fail = () => { throw Error(); };
    vi.stubGlobal('window', { [androidBridgeName]: { signingState: fail, openSign: fail, openSigner: fail } });
    const bridge = androidSigning()!;
    expect(bridge.signingState()).toBe('unavailable');
    bridge.openSign(request_id);
    bridge.openSigner();
  });

  it('署名の画面は依頼の ID のときだけ、Android の窓口の物として開く', () => {
    const opened: string[] = [];
    const native = {
      signingState() { return 'ready'; },
      // Android の窓口は、窓口の物として呼ばないと動かない（取り出して呼ぶと例外）。
      openSign(this: unknown, id: string) { if (this !== native) throw Error(); opened.push(id); },
      openSigner() {},
    };
    vi.stubGlobal('window', { [androidBridgeName]: native });
    const bridge = androidSigning()!;
    bridge.openSign('../other');
    bridge.openSign(request_id);
    expect(opened).toEqual([request_id]);
  });
});

it('署名のボタンを出せないときの案内', () => {
  expect(signingHint(null)).toBe('Windows のパソコン版か、Android 版（Pixel など）で署名してください');
  expect(signingHint('nokey')).toContain('設定の「依頼の署名」で、このスマホを署名の端末に');
  expect(signingHint('unavailable')).toContain('このスマホでは署名できません');
});

it('依頼を覚えて消し、変更を知らせる', () => {
  const saved = new Map<string, string>();
  vi.stubGlobal('sessionStorage', { setItem: saved.set.bind(saved), removeItem: saved.delete.bind(saved), getItem: saved.get.bind(saved) });
  const changed = vi.fn();
  const stop = subscribeRequestFocus(changed);
  setRequestFocus(request_id);
  expect([...saved.values()]).toEqual([request_id]);
  expect(requestFocus()).toBe(request_id);
  setRequestFocus(null);
  expect(saved.size).toBe(0);
  expect(requestFocus()).toBeNull();
  stop();
  expect(changed).toHaveBeenCalledTimes(2);
});

it('保存先がなくても壊れていても覚えて消せる', () => {
  const fail = () => { throw Error(); };
  for (const storage of [undefined, { getItem: fail, setItem: fail, removeItem: fail }]) {
    vi.stubGlobal('sessionStorage', storage);
    setRequestFocus(request_id);
    expect(requestFocus()).toBe(request_id);
    setRequestFocus(null);
    expect(requestFocus()).toBeNull();
  }
});
