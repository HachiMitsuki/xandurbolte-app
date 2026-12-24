import { it } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

it('静的ページの埋め込みを禁止し、外部のスクリプトと枠は Turnstile だけを許す', () => {
  const headers = readFileSync(new URL('../public/_headers', import.meta.url), 'utf8');
  const rule = headers.match(/^\/\*[ \t]*\r?\n((?:[ \t]+[^\r\n]+(?:\r?\n|$))+)/m)?.[1];
  assert.ok(rule);
  assert.match(rule, /^[ \t]+X-Frame-Options:\s*DENY\s*$/im);
  assert.match(rule, /^[ \t]+X-Content-Type-Options:\s*nosniff\s*$/im);
  const csp = rule.match(/^[ \t]+Content-Security-Policy:\s*(.+)$/im)?.[1];
  assert.ok(csp);
  const directives = csp.split(';').map((part) => part.trim());
  assert.ok(directives.includes("frame-ancestors 'none'"));
  assert.deepEqual(directives.filter((part) => /^script-src\b/i.test(part)), ["script-src 'self' https://challenges.cloudflare.com"]);
  assert.deepEqual(directives.filter((part) => /^frame-src\b/i.test(part)), ['frame-src https://challenges.cloudflare.com']);
});

it('index.html の script はすべて src で読み込む', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  for (const [tag] of html.matchAll(/<script\b[^>]*>/gi)) {
    assert.match(tag, /\ssrc\s*=\s*["'][^"']+["']/i);
  }
});
