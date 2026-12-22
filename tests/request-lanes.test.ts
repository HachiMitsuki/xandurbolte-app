import { readFileSync } from 'node:fs';
import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { RequestLanesView } from '../src/client/RequestLanes';
import { collapsedValue, laneFirst, laneRows, requestTime } from '../src/client/request-lanes-view';
import { openRequestSummary } from '../src/server/request-board';
import type { OpenRequestBoard, OpenRequestItem } from '../src/shared/claude-requests';

const since = '2026-12-19T06:00:00Z';
type Status = OpenRequestItem['status'];
function board(...statuses: Status[]): OpenRequestBoard {
  const counts = { signing: 0, queued: 0, running: 0, waiting: 0 };
  const requests = statuses.map((status, i) => {
    counts[status]++;
    return { status, id: String(i), goal_id: 'g', goal_title: '点検' + i, machine_name: '家', team_id: null,
      is_reply: false, stale_notified_at: null, summary: '', written_by: null, written_via: null, since };
  });
  return { checked_at: since, counts, requests };
}
const noop = () => {};
function render(data: OpenRequestBoard | null, props: Partial<ComponentProps<typeof RequestLanesView>> = {}) {
  return renderToStaticMarkup(createElement(RequestLanesView, { board: data, home: true, now: Date.parse(since), failed: false,
    signError: '', busy: false, canSign: false, phoneSign: null, expanded: {}, collapsed: {},
    onToggle: noop, onMore: noop, onRetry: noop, onSign: noop, onOpen: noop, ...props }));
}

it('未来・分・時・日の境目と状態で時間を言い分ける', () => {
  const time = (minutes: number, status: Status = 'running') => requestTime({ status, since }, Date.parse(since) + minutes * 60000);
  expect(time(-1)).toBe('1 分未満');
  expect(time(0.9, 'waiting')).toBe('たった今');
  expect(time(1, 'signing')).toBe('1 分前から');
  expect(time(12)).toBe('12 分経過');
  expect(time(60)).toBe('1 時間経過');
  expect(time(125, 'queued')).toBe('2 時間 5 分前から');
  expect(time(1440)).toBe('1 日経過');
});

it('空行と末尾の印を除き、絵文字を分けずに200字に収める', () => {
  expect(openRequestSummary('signing', ' \n一\r\n\n二\n三\n四')).toBe('一\n二\n三…');
  expect(openRequestSummary('signing', '一\n\n二\n三\n')).toBe('一\n二\n三');
  expect(openRequestSummary('signing', ' \n ')).toBe('');
  expect(openRequestSummary('waiting', '前\n \n質問\n続き\n\n【返事待ち】\n')).toBe('質問\n続き');
  expect(openRequestSummary('waiting', '【返事待ち】')).toBe('');
  expect(openRequestSummary('waiting', '😀'.repeat(200))).toBe('😀'.repeat(200));
  expect(openRequestSummary('signing', '😀'.repeat(201))).toBe('😀'.repeat(199) + '…');
  // 3 行でちょうど 200 字、続きがあるときも、印を入れて 200 字に収める。
  expect(openRequestSummary('signing', 'あ'.repeat(200) + '\n続き')).toBe('あ'.repeat(199) + '…');
  expect([...openRequestSummary('signing', ['い'.repeat(66), 'い'.repeat(66), 'い'.repeat(66), '続き'].join('\n'))]).toHaveLength(200);
  expect(openRequestSummary('running', '本文')).toBe('');
  expect(openRequestSummary('queued', '本文')).toBe('');
});

it('動いている物を先にして3件までと残りを分ける', () => {
  const data = board('queued', 'running', 'queued', 'running');
  expect(laneRows(data, 'running', false, 3).rows.map((r) => r.id)).toEqual(['1', '3', '0']);
  expect(laneRows(data, 'running', true, 3).rows).toHaveLength(4);
  expect(render(data)).toContain('ほか 1 件を出す');
  expect(render(data, { expanded: { running: true } })).toContain('3 件に戻す');
  data.counts.queued = 51;
  expect(render(data)).toContain('新しい 50 件だけ出しています');
});

it('覚えた値が無い・壊れているときは画面ごとの形に戻り、たたんでも件数は残す', () => {
  const read = (fallback: boolean) => [null, 'false', '壊れ', 'true'].map((value) => collapsedValue(value, fallback));
  expect(read(false)).toEqual([false, false, false, true]);
  expect(read(true)).toEqual([true, false, true, true]);
  const html = render(board('queued'), { collapsed: { running: true } });
  expect(html).toContain('aria-expanded="false"');
  expect(html).toContain('順番待ち 1 件');
  expect(html).not.toContain('点検');
});

it('画面の上に並ぶ帯は、別々の目印を持つ（同じだと画面を移るたびに枠が増える）', () => {
  const app = readFileSync(new URL('../src/client/App.tsx', import.meta.url), 'utf8');
  const keys = ['RequestLanes', 'NoticeInbox', 'UpdateBanner'].map((name) => app.match(new RegExp('<' + name + '\\s+key=\\{([^}]+)\\}'))?.[1]);
  expect(keys.every(Boolean)).toBe(true);
  expect(new Set(keys).size).toBe(3);
});

it('空の枠を省き、署名の見出しは押せず、案内は一度だけ', () => {
  expect(render(board())).toBe('');
  const data = board('running', 'waiting', 'signing', 'signing');
  const html = render(data);
  expect(html).toContain('<h2>署名待ち 2 件</h2>');
  expect(html.indexOf('署名待ち')).toBeLessThan(html.indexOf('返事待ち'));
  expect(html.indexOf('返事待ち')).toBeLessThan(html.indexOf('進行中'));
  expect(html).not.toContain('署名する');
  expect(html.match(/Windows のパソコン版/g)).toHaveLength(1);
  for (const props of [{ canSign: true }, { phoneSign: 'ready' as const }]) {
    const ready = render(data, props);
    expect(ready.match(/>署名する</g)).toHaveLength(2);
    expect(ready.match(/先に全文が出ます/g)).toHaveLength(1);
  }
  // 順番待ちだけのときに「進行中 0 件」と出さない。
  expect(render(board('queued'))).toContain('>順番待ち 1 件 ');
  const running = render(board('running', 'queued'));
  expect(running).not.toMatch(/署名待ち|返事待ち|goal-button/);
  expect(running).toContain('進行中 1 件');
});

it('署名待ちの残りを出すボタンは、今日だけ一覧の下、ほかは見出しの直後に一つ置く', () => {
  const data = board('signing', 'signing', 'signing', 'signing', 'waiting');
  const html = render(data, { home: false, collapsed: { waiting: true } });
  expect(html).toContain('class="request-lanes compact"');
  expect(html).toContain('class="request-lane lane-waiting folded"');
  expect(html).toMatch(/<h2>署名待ち 4 件<\/h2><button[^>]*>ほか 3 件を出す/);
  expect(html.match(/ほか 3 件を出す/g)).toHaveLength(1);
  expect(render(data, { home: false, expanded: { signing: true } })).toMatch(/<\/h2><button[^>]*>1 件に戻す/);
  const home = render(data);
  expect(home).not.toContain('request-lanes compact');
  expect(home).toMatch(/<\/ul><button[^>]*>ほか 1 件を出す/);
  expect(home.match(/ほか 1 件を出す/g)).toHaveLength(1);
});

it('ほかの画面では署名待ちを 1 件だけにし、件数と残りの出し方は残す', () => {
  expect([laneFirst('signing', true), laneFirst('signing', false), laneFirst('waiting', false)]).toEqual([3, 1, 3]);
  const html = render(board('signing', 'signing', 'signing'), { home: false, canSign: true });
  expect(html).toContain('署名待ち 3 件');
  expect(html).toContain('ほか 2 件を出す');
  expect(html.match(/>署名する</g)).toHaveLength(1);
});

it('知らせが途絶えた依頼には、確かめることを添える', () => {
  const data = board('running');
  expect(render(data)).not.toContain('受け取り役が動いているか');
  data.requests[0]!.stale_notified_at = since;
  expect(render(data)).toContain('受け取り役が動いているか');
});

it('読み込みと署名の失敗を伝え、前の表示は残す', () => {
  const first = render(null, { failed: true });
  expect(first).toContain('role="alert"');
  expect(first).toContain('依頼の状態を読み込めませんでした。');
  expect(first).toContain('読み直す');
  const stale = render(board('waiting'), { failed: true, signError: '署名の失敗' });
  expect(stale).toContain('最後に読めたときの状態です。');
  expect(stale).toContain('署名の失敗');
  expect(stale).toContain('返事をする');
});
