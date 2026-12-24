import { describe, expect, it } from 'vitest';
import { buildConnectInstructions, type ReceiverManifest } from '../src/shared/connect-instructions';

const code = 'xbc_' + 'A1b2C3d4'.repeat(5) + 'Xyz';
const winSha = 'a'.repeat(64), macSha = 'B'.repeat(64);
const receiver: ReceiverManifest = { version: '0.2.0', files: {
  'windows-x64': { file: 'xandurbolte-receiver-x64.exe', sha256: winSha },
  'macos-universal': { file: 'xandurbolte-receiver-macos', sha256: macSha },
} };
const input = { origin: 'https://xandurbolte.example', code, expires: '2026-12-17 18:30', receiver, sendsTest: true };

it('ゴールに結んだ鍵だけテストの依頼を案内する', () => {
  expect(buildConnectInstructions(input)).toContain('つながりました。Yuirelay の画面に戻ってください。1〜2 分でテストの依頼が返り、緑になります');
  const text = buildConnectInstructions({ ...input, sendsTest: false });
  expect(text).toContain('つながりました。Yuirelay の「AI の口」の画面の「パソコン」の一覧に、このパソコンが出ます');
  expect(text).not.toContain('テストの依頼');
});
const count = (text: string, part: string) => text.split(part).length - 1;

describe('AI に貼る指示文', () => {
  it('値がすべて入り、{…} の印と undefined が残らない', () => {
    const text = buildConnectInstructions(input);
    for (const value of [input.origin, code, input.expires, '0.2.0', 'xandurbolte-receiver-x64.exe', winSha, 'xandurbolte-receiver-macos', macSha]) expect(text).toContain(value);
    expect(text).not.toMatch(/\{[A-Za-z]+\}/);
    expect(text).not.toContain('undefined');
    // 手順書に元からある <理由コード> 以外の <…> の印は残らない
    expect([...text.matchAll(/<[^>\n]*>/g)].map((m) => m[0])).toEqual(['<理由コード>']);
    expect(text).toContain(`- サーバー: ${input.origin}`);
    expect(text).toContain(`Windows の PowerShell: & "$env:TEMP\\xandurbolte-receiver-x64.exe" --setup --runner claude --server ${input.origin} --code ${code}`);
  });

  it('つなぐ鍵が出るのは「値」の行と手順 5 のコマンドの行（Windows 2 行・Mac 1 行）だけ', () => {
    const text = buildConnectInstructions(input);
    expect(count(text, code)).toBe(4);
    const lines = text.split('\n').filter((line) => line.includes(code));
    expect(lines).toHaveLength(4);
    expect(lines[0]).toMatch(/^- つなぐ鍵: /);
    for (const line of lines.slice(1)) expect(line).toContain('--code ' + code);
    expect(text.indexOf('## 手順')).toBeLessThan(text.indexOf(lines[1]!));
  });

  it('Mac の配布が無いときは、Mac の手順の代わりに「準備中・止まって持ち主に伝える」が入る（鍵は 3 か所）', () => {
    const text = buildConnectInstructions({ ...input, receiver: { version: '0.2.0', files: { 'windows-x64': receiver.files['windows-x64']! } } });
    expect(text).toContain('Mac 版は準備中です。この種類のパソコンなら、止まって持ち主に伝える');
    expect(text).not.toContain('shasum');
    expect(text).not.toContain('chmod');
    expect(text).not.toContain('xandurbolte-receiver-macos');
    expect(count(text, code)).toBe(3);
    expect(text).toContain('Get-FileHash');
  });

  it('Windows の配布が無いときも同じ（鍵は 2 か所）', () => {
    const text = buildConnectInstructions({ ...input, receiver: { version: '0.2.0', files: { 'macos-universal': receiver.files['macos-universal']! } } });
    expect(text).toContain('Windows 版は準備中です。この種類のパソコンなら、止まって持ち主に伝える');
    expect(text).not.toContain('Get-FileHash');
    expect(text).not.toContain('certutil');
    expect(count(text, code)).toBe(2);
    expect(text).toContain('shasum -a 256');
  });

  it('ターミナル版のログインはアプリのログインと別だと書き、NG のときの直し方（claude auth login）を持ち主に頼ませる', () => {
    const text = buildConnectInstructions(input);
    const line = text.split('\n').find((l) => l.includes('アプリのログインとは別'));
    expect(line).toBeDefined();
    expect(line).toContain('ターミナル版 Claude Code');
    expect(line).toContain('RESULT=NG claude-not-logged-in');
    expect(line).toContain('`claude auth login`');
    expect(line).toContain('あなたが代わりに動かさない');
    // 手順 2 のすぐ下（手順 5 で NG が出る前に読まれる）
    const lines = text.split('\n');
    expect(lines[lines.indexOf(line!) - 1]).toMatch(/^2\. /);
    // 手順 6 の「同じコマンドをくり返さない」は、この NG だけ別だと書いてある
    expect(text).toContain('同じコマンドをくり返さない（claude-not-logged-in だけは別');
    expect(text).toContain('5 分にする');
  });

  it('v5: Claude Code 専用。Codex 向けの手順は無く、Codex に貼られたら手順の前で止まってパソコン版のボタンを案内させる', () => {
    const text = buildConnectInstructions(input);
    expect(text).toContain('（Claude Code への手順書・v5）');
    expect(text).toContain('あなた（このパソコンの Claude Code）へ');
    // Codex で入れる手順・Codex の NG の直し方は消えた（2026-12-18 の試しで、Codex に貼る道は Codex 側に止められた）
    for (const gone of ['`codex --version`', 'codex login', 'codex-not-logged-in', 'codex-model-unavailable', 'サンドボックスの外', '無ければ Codex']) {
      expect(text).not.toContain(gone);
    }
    // Codex に貼られたときは、どのコマンドより前で止まり、パソコン版のボタンを案内する
    const stop = text.split('\n').find((line) => line.startsWith('あなたが Claude Code でない（Codex など）なら'));
    expect(stop).toBeDefined();
    expect(stop).toContain('ここで止まり');
    expect(stop).toContain('Windows のパソコン版');
    expect(stop).toContain('「このパソコンで受け取る」を押してください');
    expect(stop).toContain('Codex だけの Mac はいまはつなげません');
    expect(text.indexOf(stop!)).toBeLessThan(text.indexOf('## 値'));
    expect(stop).not.toContain(code);
    // Claude Code が無いときは止まって、入れてもらう（自分で入れない・Codex は探さない）
    const step2 = text.split('\n').find((line) => line.startsWith('2. '));
    expect(step2).toContain('`claude --version` が動くか確かめる。動かなければ止まり');
    expect(step2).toContain('自分で入れない');
    expect(text).toContain('Claude Code や Codex を自分で入れること');
    // 受け取り役にも Claude Code を選ばせる（見つからなければ、黙って Codex にせず no-claude で止まる）
    const setupLines = text.split('\n').filter((line) => line.includes('--setup'));
    expect(setupLines).toHaveLength(3);
    for (const line of setupLines) expect(line).toContain('--setup --runner claude --server ');
  });

  it('Mac の配布があるときだけ、バックグラウンド項目をオフにしないことと、フォルダの許可の答え方を伝えさせる', () => {
    for (const sendsTest of [true, false]) {
      const lines = buildConnectInstructions({ ...input, sendsTest }).split('\n');
      const ok = lines.findIndex((line) => line.includes('RESULT=OK'));
      // 「伝えて終える」のすぐ下に置く（離すと、読まずに終えてしまうため）
      expect(lines[ok + 1]).toMatch(/^ {5}Mac では、終える前に次も伝える/);
      expect(lines[ok + 1]).toContain('「バックグラウンド項目が追加されました」というお知らせが出ても、オフにしないでください');
      expect(lines[ok + 1]).toContain('自分が頼んだ依頼でそのフォルダを使うなら許可し、覚えが無ければ許可しないでください');
      expect(lines[ok + 2]).toContain('RESULT=NG');
    }
    const winOnly = buildConnectInstructions({ ...input, receiver: { version: '0.2.0', files: { 'windows-x64': receiver.files['windows-x64']! } } });
    expect(winOnly).not.toContain('バックグラウンド項目');
  });

  it('住所の末尾の / があってもなくても同じ文になる', () => {
    const plain = buildConnectInstructions(input);
    expect(buildConnectInstructions({ ...input, origin: input.origin + '/' })).toBe(plain);
    expect(buildConnectInstructions({ ...input, origin: input.origin + '//' })).toBe(plain);
    expect(plain).not.toContain('example//');
  });
});
