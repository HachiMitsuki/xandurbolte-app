import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { execPath } from 'node:process';
import { describe, expect, it } from 'vitest';
import { findPublicKey } from '../desktop/scripts/verify-signature.mjs';

const root = new URL('../', import.meta.url);
const key = readFileSync(new URL('desktop/updater.key.pub', root), 'utf8');
const { version } = JSON.parse(readFileSync(new URL('public/downloads/latest.json', root), 'utf8')) as { version: string };
const installer = 'public/downloads/Xandurbolte_x64-setup.exe';
const verify = (signed: string) => spawnSync(execPath, ['desktop/scripts/verify-signature.mjs', 'desktop/updater.key.pub', installer, `${installer}.sig`, signed], { encoding: 'utf8' });

describe('パソコン版の更新の署名', () => {
  // 食い違う物を配ると、入れている人のパソコン版が、二度と自動で新しくならない。
  it('配っているインストーラーの署名が、公開の鍵と版に合う', () => {
    expect(verify(version).status).toBe(0);
    expect(verify('0.0.1').status).toBe(1);
  });

  // 2026-12-28: 文字の検索で切り出した鍵の後ろに、実行ファイルの隣の文字が付いていた。
  it('実行ファイルから鍵を取り出すとき、すぐ後ろに続く文字を入れない', () => {
    for (const after of ['requireSignedVersion', 'A', '\0', '']) expect(findPublicKey(`pubkey${key}${after}`)).toBe(key);
    expect(() => findPublicKey('no key here')).toThrow();
  });
});
