import { describe, expect, it } from 'vitest';
import { buildConnectInstructions, type ReceiverManifest } from '../src/shared/connect-instructions';

const code = 'xbc_' + 'A1b2C3d4'.repeat(5) + 'Xyz';
const winSha = 'a'.repeat(64), macSha = 'B'.repeat(64);
const receiver: ReceiverManifest = { version: '0.2.0', files: {
  'windows-x64': { file: 'xandurbolte-receiver-x64.exe', sha256: winSha },
  'macos-universal': { file: 'xandurbolte-receiver-macos', sha256: macSha },
} };
const input = { origin: 'https://xandurbolte.example', code, expires: '2026-12-17 18:30', receiver };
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
    expect(text).toContain(`Windows の PowerShell: & "$env:TEMP\\xandurbolte-receiver-x64.exe" --setup --server ${input.origin} --code ${code}`);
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
    expect(text).toContain('同じコマンドをくり返さない（claude-not-logged-in・codex-not-logged-in・codex-model-unavailable だけは別');
    expect(text).toContain('5 分にする');
  });

  it('v4: Claude Code が無ければ Codex で動かし、Codex の NG の直し方を持ち主に頼ませる', () => {
    const text = buildConnectInstructions(input);
    expect(text).toContain('・v4）');
    expect(text).toContain('Claude Code（無ければ Codex）を動かして');
    expect(text).toContain('`codex --version` を確かめる');
    expect(text).toContain('RESULT=NG codex-not-logged-in なら持ち主にターミナルで `codex login`');
    expect(text).toContain('RESULT=NG codex-model-unavailable なら');
    expect(text).toContain('Claude Code や Codex を自分で入れること');
  });

  it('住所の末尾の / があってもなくても同じ文になる', () => {
    const plain = buildConnectInstructions(input);
    expect(buildConnectInstructions({ ...input, origin: input.origin + '/' })).toBe(plain);
    expect(buildConnectInstructions({ ...input, origin: input.origin + '//' })).toBe(plain);
    expect(plain).not.toContain('example//');
  });
});
