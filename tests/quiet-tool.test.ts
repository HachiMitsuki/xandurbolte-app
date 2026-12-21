import { readFileSync, readdirSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { RequestStatus } from '../src/shared/claude-requests';
import { RequestReply } from '../src/client/GoalClaudeRequests';
import { dueChipLabel } from '../src/client/due-view';
import { machineLook } from '../src/client/status-view';
import { MachineStatusBadge } from '../src/client/StatusBadge';

const client = new URL('../src/client/', import.meta.url);
const css = readFileSync(new URL('styles.css', client), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

describe('文字と形の決まり', () => {
  it('文字の大きさは4段、本文の行の高さは1.7', () => {
    const root = css.match(/:root\s*\{[^}]*\}/)?.[0] ?? '';
    for (const [name, size] of Object.entries({ title: 22, section: 16, body: 14, note: 12 })) {
      expect(root).toContain(`--text-${name}: ${size}px;`);
    }
    expect(root).toContain('--leading-body: 1.7;');
  });

  it('文字欄の幅と高さはチェック、ラジオ、ファイルに当てない', () => {
    expect(css).toMatch(/^input:where\(:not\(\[type="checkbox"\], \[type="radio"\], \[type="file"\]\)\) \{[^}]*width: 100%;[^}]*height: 46px;/m);
    expect(css).not.toMatch(/^input \{[^}]*height: 46px;/m);
    expect(css).toMatch(/^input\[type="checkbox"\] \{[^}]*width: 18px;[^}]*height: 18px;/m);
  });

  it('主・危ない・押せないボタンを分け、確認窓の危ないボタンだけ赤く塗る', () => {
    expect(css).not.toContain('.goal-button.lime');
    expect(css).toMatch(/\.goal-button\.primary \{[^}]*background: var\(--lime\)/);
    expect(css).toMatch(/\.goal-button:disabled \{[^}]*background: transparent;/);
    expect(css).toMatch(/^\.goal-button\.danger \{[^}]*color: var\(--fail-ink\)/m);
    expect(css).toMatch(/\.dialog-actions \.goal-button\.danger[^{]*\{[^}]*background: var\(--fail-ink\)/);
  });

  it('終わった依頼の左の線は完了の札と同じライムにする', () => {
    expect(css).toMatch(/\.request-card\.card-done \{[^}]*border-left-color: var\(--lime\);/);
  });

  it('広い画面で選択中の行は件数の地と字で鋼青とその上の文字色を入れ替える', () => {
    const wide = [...css.matchAll(/@media \(min-width: 769px\) \{([\s\S]*?)\n\}/g)].map((match) => match[1]).join('\n');
    expect(wide).toMatch(/\.nav-button\.active \.nav-count \{[^}]*background: var\(--on-steel\);[^}]*color: var\(--steel\);/);
  });

  it('ログインと確認窓のカードに影を付けない', () => {
    expect(css).not.toMatch(/\.(auth-card|goal-dialog)\s*\{[^}]*box-shadow:/);
  });

  it('戻せない操作には danger を付ける（コメントとチャットの文字ボタンを除く）', () => {
    const labels = ['消す', '外す', '取り消す', '抜ける', '見本を消す', 'グループを消す', 'このグループから抜ける', '依頼を取り消す', '返事を取り消す'];
    const found = new Set<string>();
    for (const file of readdirSync(client).filter((name) => name.endsWith('.tsx'))) {
      const source = readFileSync(new URL(file, client), 'utf8');
      expect(source, file).not.toContain('goal-button lime');
      for (const [button] of source.matchAll(/<button\b[\s\S]*?<\/button>/g)) {
        const classes = button.match(/className=("[^"]*"|\{[^}]*\})/)?.[1] ?? '';
        if (classes.includes('comment-delete')) continue;
        for (const label of labels) {
          if (!button.includes(`>${label}</button>`) && !button.includes(`'${label}'`)) continue;
          found.add(label);
          expect(classes, `${file} の「${label}」`).toContain('danger');
        }
      }
    }
    expect(found).toEqual(new Set(labels));
  });
});

describe('依頼の返事欄', () => {
  const reply = (status: RequestStatus) => renderToStaticMarkup(createElement(RequestReply, {
    request: { id: 'r1', status }, busy: false, onReply: async () => true,
  }));
  it('完了した依頼は続けて頼むボタンだけを出す', () => {
    expect(reply('done')).toContain('続けて頼む</button>');
    expect(reply('done')).not.toContain('<textarea');
  });
  it('返事待ちはすぐ書ける', () => {
    expect(reply('waiting')).toContain('<textarea');
    expect(reply('waiting')).toContain('返事を送る');
  });
  it('ほかの状態は何も出さない', () => {
    for (const status of ['running', 'queued', 'failed', 'signing', 'canceled'] as const) expect(reply(status)).toBe('');
  });
});

it('期限は今年だけ年を省き、曜日を付ける', () => {
  const now = new Date(2026, 11, 21);
  expect(dueChipLabel('2026-12-25', now)).toBe('12/25（金）');
  expect(dueChipLabel('2027-01-08', now)).toBe('2027/1/8（金）');
  expect(dueChipLabel('2026-12-27', now)).toBe('12/27（日）');
});

describe('パソコンの札', () => {
  const now = new Date('2026-12-21T03:00:00Z');
  const recent = { paused: 0, last_seen_at: '2026-12-21T02:57:00Z' } as const;
  const paused = { ...recent, paused: 1 } as const;
  const missing = { ...recent, last_seen_at: null };
  it('停止を優先し、3分前までは受付中、未接続と4分前は注意の印にする', () => {
    expect(machineLook(paused, now)).toMatchObject({ label: '止めています', tone: 'off', icon: 'pause' });
    expect(machineLook(recent, now)).toMatchObject({ label: '受付中', tone: 'ready', icon: 'dot' });
    expect(machineLook(missing, now)).toMatchObject({ label: '見に来ていない', tone: 'stalled', icon: 'warning' });
    expect(machineLook({ ...recent, last_seen_at: '2026-12-21T02:56:00Z' }, now)).toEqual(machineLook(missing, now));
  });
  it('3種類の印はどれも動かず、説明は読み上げでも分かる', () => {
    const icons = [paused, { ...recent, last_seen_at: new Date().toISOString() }, missing].map((machine) => {
      const html = renderToStaticMarkup(createElement(MachineStatusBadge, { machine }));
      const { description } = machineLook(machine);
      expect(html).not.toContain('spinner');
      expect(html).toContain(`title="${description}"`);
      expect(html).toContain(`class="visually-hidden">${description}</span>`);
      expect(html).toContain('<svg');
      return html.match(/<svg[\s\S]*?<\/svg>/)?.[0];
    });
    expect(new Set(icons).size).toBe(3);
  });
});
