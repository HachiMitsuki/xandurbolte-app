/**
 * サンドボックスの中だけで動かす Yuirelay。サーバーの処理と画面は本物で、データはメモリの中だけに置く。
 * ログインは試しの入口（/__check/login）で済ませる（登録の画面はここでは確かめない）。
 */
import { readFile } from 'node:fs/promises';
import { createServer, type RequestListener } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { extname, join, normalize } from 'node:path';
import { createApp } from '../../../src/server/app';
import { createSession, SESSION_MAX_AGE } from '../../../src/server/session';
import { createMemoryStores } from '../../../src/server/stores/memory';

const types: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' };
export const userId = '44444444-4444-4444-8444-444444444444';

/** `secure` があれば https（配る組み立てのパソコン版は https にしかつながらない）。証明書はサンドボックスの中で作る（login.ts）。 */
export async function startServer(dist: string, port: number, secure?: { host: string; pfx: Buffer; passphrase: string }) {
  const stores = createMemoryStores();
  const app = createApp({ stores });
  const now = new Date();
  await stores.users.create({ id: userId, email: 'check@example.com', password_hash: '', password_salt: '', password_iterations: 100000, created_at: now.toISOString() });
  const token = await createSession(stores.sessions, userId, now);
  const origin = secure ? `https://${secure.host}` : `http://localhost:${port}`;
  const answerTo: RequestListener = (req, res) => { void (async () => {
    const url = new URL(req.url ?? '/', origin);
    if (url.pathname === '/__check/login') {
      res.writeHead(302, { Location: '/', 'Set-Cookie': `xb_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MAX_AGE}${secure ? '; Secure' : ''}` }).end();
      return;
    }
    if (/^\/(api|mcp|oauth)(\/|$)/.test(url.pathname)) {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks);
      const answer = await app.request(new Request(url, { method: req.method, headers: req.headers as Record<string, string>, ...(body.length ? { body } : {}) }));
      const headers: Record<string, string> = {};
      answer.headers.forEach((value, name) => { headers[name] = value; });
      res.writeHead(answer.status, headers).end(Buffer.from(await answer.arrayBuffer()));
      return;
    }
    const path = normalize(url.pathname).replace(/^[\\/]+/, '');
    const file = extname(path) ? path : 'index.html';
    try { res.writeHead(200, { 'Content-Type': types[extname(file)] ?? 'application/octet-stream' }).end(await readFile(join(dist, file))); }
    catch { res.writeHead(404).end(); }
  })().catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); }); };
  const server = secure ? createSecureServer({ pfx: secure.pfx, passphrase: secure.passphrase }, answerTo) : createServer(answerTo);
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  return { stores, origin, close: () => server.close() };
}
