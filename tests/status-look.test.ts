import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { requestStatusLabels, type RequestStatus } from '../src/shared/claude-requests';
import { GoalStatusBadge, GoalStatusIcon, GoalStatusMark, RequestStatusBadge, RequestSummary } from '../src/client/StatusBadge';
import { goalTone, requestLook, requestSummary, stalledHint, stalledLabel, yourTurnLabel } from '../src/client/status-view';

// 「待機中・進行中・完了の差が分かりにくい」への直し（2026-12-21・ゴール 89c853ad-4666-4616-8003-be14d87383cd）。
// 状態ごとに、色（tone の class）・形（アイコン）・言葉の 3 つが別々であること、動くのは動いている依頼だけであることを確かめる。
const statuses = Object.keys(requestStatusLabels) as RequestStatus[];
const request = (status: RequestStatus, stale: string | null = null) => ({ status, stale_notified_at: stale });
const badge = (status: RequestStatus, stale: string | null = null) => renderToStaticMarkup(createElement(RequestStatusBadge, { request: request(status, stale) }));
/** 札の中のアイコンの部分（SVG か回る輪）だけを抜き出す。形の違いを確かめるため。 */
const icon = (html: string) => html.match(/<svg[\s\S]*?<\/svg>|<span class="status-spinner"[^>]*><\/span>/)?.[0] ?? '';

describe('依頼の状態の札', () => {
  it('どの状態も、待機中・進行中・完了・失敗・取り消しのどれかに入る', () => {
    const groups = Object.fromEntries(statuses.map((status) => [status, requestLook(request(status)).group]));
    expect(groups).toEqual({ signing: '待機中', queued: '待機中', waiting: '待機中', running: '進行中', done: '完了', failed: '失敗', canceled: '取り消し' });
  });

  it('順番待ち・動いている・終わった・失敗は、色の class もアイコンの形も言葉も全部ちがう（色だけに頼らない）', () => {
    const main = (['queued', 'running', 'done', 'failed'] as const).map((status) => ({ status, html: badge(status) }));
    expect(new Set(main.map(({ html }) => html.match(/tone-[a-z]+/)?.[0])).size).toBe(4);
    expect(new Set(main.map(({ html }) => icon(html))).size).toBe(4);
    for (const { status, html } of main) expect(html).toContain(requestStatusLabels[status]);
    // 署名待ちと返事待ちも、同じ「あなたの番」の色で、絵（ペン・吹き出し）が違う。
    expect(icon(badge('signing'))).not.toBe(icon(badge('waiting')));
    expect(icon(badge('canceled'))).not.toBe(icon(badge('queued')));
  });

  it('回る輪は動いている依頼だけに付き、ほかの札には付かない', () => {
    for (const status of statuses) {
      expect(badge(status).includes('status-spinner'), status).toBe(status === 'running');
      expect(requestLook(request(status)).moving, status).toBe(status === 'running');
    }
  });

  it('署名待ちと返事待ちには「あなたの番」を添え、順番待ちには添えない', () => {
    expect(badge('signing')).toContain(yourTurnLabel);
    expect(badge('waiting')).toContain(yourTurnLabel);
    expect(badge('queued')).not.toContain(yourTurnLabel);
    expect(badge('running')).not.toContain(yourTurnLabel);
  });

  it('画面読み上げには大きな分け方も読み、札に手を置くと何を待っているかが出る', () => {
    expect(badge('signing')).toContain('<span class="visually-hidden">待機中: </span>署名待ち');
    expect(requestLook(request('signing')).description).toBe('待機中: 署名待ち（あなたの番・署名すると動きます）');
    expect(requestLook(request('queued')).description).toBe('待機中: 順番待ち（パソコンが受け取るのを待っています）');
    expect(badge('queued')).toContain('title="待機中: 順番待ち（パソコンが受け取るのを待っています）"');
    expect(badge('done')).toContain('<span class="visually-hidden">完了: </span>終わった');
    expect(requestLook(request('done')).description).toBe('完了: 終わった');
  });

  it('パソコンから知らせが無いまま期限が過ぎた依頼は、動きを止め、「知らせが無い」の点線の札と説明を出す', () => {
    const look = requestLook(request('running', '2026-12-21T02:00:00.000Z'));
    expect(look).toMatchObject({ tone: 'stalled', group: '進行中', label: stalledLabel, moving: false, hint: stalledHint });
    // 「動いている」のまま警告の印を付けると食い違って迷うため、言葉も変える（初見の見直しで迷われた）。
    expect(badge('running', '2026-12-21T02:00:00.000Z')).toContain(`</span>${stalledLabel}</strong>`);
    expect(badge('running', '2026-12-21T02:00:00.000Z')).not.toContain('status-spinner');
    // 動いていない依頼の stale_notified_at は見ない（期限が延びたら null に戻るが、念のため）。
    expect(requestLook(request('done', '2026-12-21T02:00:00.000Z')).tone).toBe('done');
  });

  it('「待ち」は何を待っているか分かるよう「順番待ち」と出す', () => {
    expect(requestStatusLabels.queued).toBe('順番待ち');
  });
});

describe('依頼の内わけ', () => {
  it('進行中・待機中・完了・失敗・取り消しの順に、0 件の分けを除いて数える', () => {
    const { items, yourTurn } = requestSummary([request('done'), request('queued'), request('signing'), request('running'), request('done'), request('canceled')]);
    expect(items.map(({ group, count }) => `${group}${count}`)).toEqual(['進行中1', '待機中2', '完了2', '取り消し1']);
    expect(yourTurn).toBe(1);
    expect(requestSummary([]).items).toEqual([]);
  });

  it('進行中は 1 件でも動いていれば回る札、全部知らせが無ければ止まった札。待機中はあなたの番があれば琥珀に塗る', () => {
    expect(requestSummary([request('running'), request('running', 'x')]).items[0]!.tone).toBe('active');
    expect(requestSummary([request('running', 'x')]).items[0]!.tone).toBe('stalled');
    expect(requestSummary([request('queued')]).items[0]!.tone).toBe('wait');
    expect(requestSummary([request('queued'), request('waiting')]).items[0]!.tone).toBe('turn');
    const html = renderToStaticMarkup(createElement(RequestSummary, { requests: [request('running'), request('waiting')] }));
    expect(html).toContain('aria-label="依頼の内わけ"');
    expect(html).toContain('status-spinner');
    expect(html).toContain(`うち${yourTurnLabel} 1`);
    expect(html).not.toContain(`うち${stalledLabel}`);
    // 知らせが無い依頼も進行中に数え、内わけに「うち知らせが無い」を添える。
    const stalledHtml = renderToStaticMarkup(createElement(RequestSummary, { requests: [request('running'), request('running', 'x')] }));
    expect(stalledHtml).toContain(`進行中<span class="summary-count">2</span><span class="summary-note">うち${stalledLabel} 1</span>`);
    expect(renderToStaticMarkup(createElement(RequestSummary, { requests: [] }))).toBe('');
  });
});

describe('ゴールの状態の札（言葉入り）', () => {
  const goal = (status: 'none' | 'doing', completed_at: string | null = null) => ({ status, completed_at });
  const pill = (tone: 'none' | 'doing' | 'done') => renderToStaticMarkup(createElement(GoalStatusBadge, { tone }));

  it('まだ・進行中・完了は、札の言葉も色の種類も印の形もちがう', () => {
    const pills = (['none', 'doing', 'done'] as const).map(pill);
    expect(pills.map((html) => html.match(/<span class="goal-pill-text">([^<]+)<\/span>/)?.[1])).toEqual(['まだ', '進行中', '完了']);
    expect(pills.map((html) => html.match(/class="goal-pill (goal-pill-\w+)"/)?.[1])).toEqual(['goal-pill-none', 'goal-pill-doing', 'goal-pill-done']);
    expect(new Set(pills.map((html) => html.match(/<svg[\s\S]*<\/svg>/)?.[0])).size).toBe(3);
    // まだ＝点線の丸、進行中＝再生（塗った三角）、完了＝チェック
    expect(pills[0]).toContain('stroke-dasharray');
    expect(pills[1]).toMatch(/<path d="M5\.2 3\.3v9\.4l7\.6-4\.7z" fill="currentColor"/);
  });

  it('完了の日時があれば、状態の欄が進行中でも完了と出す', () => {
    expect(goalTone(goal('doing', '2026-12-21T00:00:00.000Z'))).toBe('done');
    expect(goalTone(goal('doing'))).toBe('doing');
    expect(goalTone(goal('none'))).toBe('none');
    expect(renderToStaticMarkup(createElement(GoalStatusBadge, { goal: goal('none', '2026-12-21T00:00:00.000Z') }))).toContain('goal-pill-done');
  });

  it('読み上げは札の言葉（まだ・進行中・完了）を 1 回だけ読む。印は読み上げない', () => {
    const html = pill('doing');
    expect(html).toContain('<svg class="goal-icon" viewBox="0 0 16 16" aria-hidden="true"');
    expect(html).not.toContain('role="img"');
    expect(html.replace(/<[^>]+>/g, '')).toBe('進行中');
    // 状態の欄の言葉の横の印も読み上げない（「状態 進行中」と言葉が横にあるため）
    expect(renderToStaticMarkup(createElement(GoalStatusMark, { tone: 'done' }))).toBe('<span class="goal-mark goal-done" aria-hidden="true">' + renderToStaticMarkup(createElement(GoalStatusIcon, { tone: 'done' })) + '</span>');
  });

  it('ゴールの札は動かない（動くのは動いている依頼だけ）', () => {
    for (const tone of ['none', 'doing', 'done'] as const) expect(pill(tone)).not.toContain('spinner');
  });

  it('札は 3 つとも同じ幅で、完了のゴールは名前を少し薄くする', () => {
    const css = readFileSync(new URL('../src/client/styles.css', import.meta.url), 'utf8');
    expect(css).toMatch(/\.goal-pill \{[^}]*\bwidth: 5\.8em;/);
    expect(css).not.toMatch(/\.goal-pill-(none|doing|done) \{[^}]*\bwidth:/);
    expect(css).toMatch(/\.goal-pill-done \+ span \{ color: rgb\(23 42 55 \/ 68%\); \}/);
  });
});

describe('動きの決まり（styles.css）', () => {
  // 注釈（/* … */）は消してから読む（注釈の中の文字を、決まりの名前と取り違えないため）。
  const css = readFileSync(new URL('../src/client/styles.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  it('動きを付けるのは回る輪と動いている札の光だけ', () => {
    const animated = [...css.matchAll(/([^{}]+)\{[^{}]*\banimation:\s*([^;]+);/g)].filter((match) => match[2]!.trim() !== 'none').map((match) => match[1]!.trim());
    expect(animated).toEqual(['.status-spinner', '.request-card.card-active::before']);
  });

  it('動きを減らす設定の人には、どちらも止める', () => {
    const reduced = css.match(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/)?.[1] ?? '';
    expect(reduced).toMatch(/\.status-spinner, \.request-card\.card-active::before \{ animation: none; \}/);
  });
});
