import { describe, expect, it } from 'vitest';
import { actionCandidates, hasUnread, mergeMessages, parseTeamHash, teamChatHash, teamMinutesHash } from '../src/client/team-view';
import { encodeWav, splitSamples } from '../src/client/audio-chunks';
import { wavSeconds } from '../src/server/transcribe';

describe('チャットと議事録の住所', () => {
  it('chat・minutes・minutes/<id> を読み、作った住所は読み戻せる', () => {
    expect(parseTeamHash('#/teams/t1/chat')).toEqual({ kind: 'chat', teamId: 't1' });
    expect(parseTeamHash('#/teams/t1/minutes')).toEqual({ kind: 'minutes', teamId: 't1', minutesId: null });
    expect(parseTeamHash('#/teams/t1/minutes/m%2F1')).toEqual({ kind: 'minutes', teamId: 't1', minutesId: 'm/1' });
    expect(parseTeamHash('#/teams/t1/minutes/%E0%A4%A')).toBeNull();
    expect(parseTeamHash('#/teams/t1/goals/g1')).toEqual({ kind: 'team', teamId: 't1', goalId: 'g1' });
    expect(parseTeamHash('#/teams/t1/chat/x')).toBeNull();
    expect(parseTeamHash(teamChatHash('グ/ループ'))).toEqual({ kind: 'chat', teamId: 'グ/ループ' });
    expect(parseTeamHash(teamMinutesHash('t', 'm 1'))).toEqual({ kind: 'minutes', teamId: 't', minutesId: 'm 1' });
  });
});

describe('チャットの小さな計算', () => {
  it('未読は最後の番号が読んだ所より大きいとき', () => {
    expect(hasUnread({ last_message_seq: 3, last_read_seq: 2 })).toBe(true);
    expect(hasUnread({ last_message_seq: 3, last_read_seq: 3 })).toBe(false);
    expect(hasUnread({ last_message_seq: 0, last_read_seq: 0 })).toBe(false);
  });
  it('発言を番号で並べてつなぎ、同じ番号は新しい方に置き換える', () => {
    const merged = mergeMessages([{ seq: 2, v: 'a' }, { seq: 1, v: 'a' }], [{ seq: 3, v: 'b' }, { seq: 2, v: 'b' }]);
    expect(merged).toEqual([{ seq: 1, v: 'a' }, { seq: 2, v: 'b' }, { seq: 3, v: 'b' }]);
  });
  it('議事録の本文から、箇条書きと番号付きの行をゴールの候補にする', () => {
    const body = '## 決めたこと\n- 見積もりを出す\n* [ ] 会場を押さえる\n- [x] 済んだこと\n1. 予算を決める\n2) 連絡する\n普通の文\n-ハイフンだけ\n  - 字下げした行\n- ' + 'あ'.repeat(200);
    const candidates = actionCandidates(body);
    expect(candidates.slice(0, 6)).toEqual(['見積もりを出す', '会場を押さえる', '済んだこと', '予算を決める', '連絡する', '字下げした行']);
    expect([...candidates[6]!]).toHaveLength(128);
    expect(candidates).toHaveLength(7);
  });
});

describe('文字起こしに送る音', () => {
  it('16kHz・1ch・16bit の WAV にし、サーバーが長さを読める', () => {
    const bytes = encodeWav(new Float32Array(16000 * 3).fill(0.5));
    let raw = '';
    for (const b of bytes) raw += String.fromCharCode(b);
    expect(wavSeconds(btoa(raw))).toBe(3);
    const view = new DataView(bytes.buffer);
    expect(view.getInt16(44, true)).toBe(16383);
  });
  it('1 分ずつに切り、0.5 秒未満の切れ端は前に足す', () => {
    const rate = 16000;
    expect(splitSamples(new Float32Array(rate * 150)).map((p) => p.length / rate)).toEqual([60, 60, 30]);
    expect(splitSamples(new Float32Array(rate * 120 + rate / 4)).map((p) => p.length)).toEqual([rate * 60, rate * 60 + rate / 4]);
    expect(splitSamples(new Float32Array(rate / 4)).map((p) => p.length)).toEqual([rate / 4]);
    expect(splitSamples(new Float32Array(0))).toEqual([]);
  });
});
