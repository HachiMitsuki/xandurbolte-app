import { it } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { lockedParts, lockFiles, lockFingerprint, outputPath, withoutEmails } from '../scripts/third-party-notices.mjs';

const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const notices = read(outputPath);

it('部品の版が変わったら、著作権表示の文書も作り直してある', () => {
  assert.equal(notices.match(/^lock: ([0-9a-f]{64})$/m)?.[1], lockFingerprint(),
    `${lockFiles.join('・')} のどれかが変わりました。node scripts/third-party-notices.mjs で ${outputPath} を作り直してください。`);
});

it('Yuirelay 自身の版を上げただけでは変わらず、部品の版が変われば変わる', () => {
  const npm = (own: string, react: string) => JSON.stringify({ version: own, packages: { '': { version: own }, 'node_modules/react': { version: react } } });
  assert.deepEqual(lockedParts('package-lock.json', npm('1.0.0', '19.0.0')), lockedParts('package-lock.json', npm('1.1.0', '19.0.0')));
  assert.deepEqual(lockedParts('package-lock.json', npm('1.0.0', '19.0.1')), ['node_modules/react 19.0.1']);
  const cargo = (own: string, rand: string) => `[[package]]\nname = "receiver"\nversion = "${own}"\n\n[[package]]\nname = "rand"\nversion = "${rand}"\nsource = "registry+x"\n`;
  assert.deepEqual(lockedParts('Cargo.lock', cargo('0.4.0', '1.0.0')), ['rand 1.0.0']);
  assert.deepEqual(lockedParts('Cargo.lock', cargo('0.4.1', '1.0.1')), ['rand 1.0.1']);
});

it('画面とサーバーに入る npm の部品が、版つきで全部載っている', () => {
  const lock = JSON.parse(read('package-lock.json')) as { packages: Record<string, { version: string; dev?: boolean; devOptional?: boolean; optional?: boolean }> };
  const lines = new Set(notices.split(/\r?\n/));
  const shipped = Object.entries(lock.packages).filter(([where, info]) => where && !info.dev && !info.devOptional && !info.optional);
  assert.ok(shipped.length > 0);
  for (const [where, info] of shipped) {
    const name = `${where.slice(where.lastIndexOf('node_modules/') + 'node_modules/'.length)} ${info.version}`;
    assert.ok(lines.has(name), `${name} が載っていません。`);
  }
});

it('一覧の番号の文が全部あり、文の無い部品が無い', () => {
  const list = notices.slice(0, notices.search(/^使用条件の文\r?\n=/m));
  const bodies = new Set([...notices.matchAll(/^\[(\d+)\]\r?$/gm)].map(([, n]) => n));
  const parts = [...list.matchAll(/^ {2}文: (.*?)\r?$/gm)];
  assert.equal(parts.length, [...list.matchAll(/^ {2}条件: \S/gm)].length);
  assert.ok(parts.length > 300);
  for (const [, numbers] of parts) {
    const found = [...(numbers ?? '').matchAll(/\[(\d+)\]/g)].map(([, n]) => n);
    assert.ok(found.length > 0 && found.every((n) => bodies.has(n)), numbers);
  }
});

it('作者のメールアドレスを載せない（名前と年は残す）', () => {
  assert.equal(withoutEmails('Copyright (c) 2015 Taro Yamada <taro@example.com>'), 'Copyright (c) 2015 Taro Yamada');
  assert.equal(withoutEmails('Copyright 2020 Hanako (hanako.a+b@mail.example.co.jp), others'), 'Copyright 2020 Hanako, others');
  assert.equal(withoutEmails('write to x@example.com now'), 'write to [email omitted] now');
  assert.equal(withoutEmails('see https://example.com/@user (c) 2020'), 'see https://example.com/@user (c) 2020');
  assert.equal(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/.test(notices), false);
});

it('利用規約のページから文書へ行ける', () => {
  assert.ok(read('public/legal.html').includes('href="/third-party-licenses.txt"'));
});
