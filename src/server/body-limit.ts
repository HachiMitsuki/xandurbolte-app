import type { Context } from 'hono';
import type { AppEnv } from './app';

// ゴール・議事録は各10万字。絵文字を \uXXXX の形で送る AI だと 1 字が 12 バイトになるので、その 10 万字分が入る大きさにする。音声だけは120秒分のWAVをbase64で送る。
export const normalBytes = 2 * 1024 * 1024;
export const publicBytes = 64 * 1024;
export const audioBytes = 6 * 1024 * 1024;

function limitFor(path: string) {
  if (/^\/api\/(?:auth(?:\/|$)|machine-connect$|invitations\/peek$)/.test(path) || path.startsWith('/oauth/')) return publicBytes;
  if (/^\/api\/teams\/[^/]+\/minutes\/[^/]+\/transcribe$/.test(path)) return audioBytes;
  return normalBytes;
}

export const jsonRequired = (c: Context<AppEnv>) =>
  c.json({ error: 'Content-Type に application/json を指定してください。' }, 415);

// 長さの申告が小さくても実測する。上限内のバイトだけを Hono の各読み取り方法で再利用する。
export async function checkBody(c: Context<AppEnv>, requireEmpty = false) {
  const body = c.req.raw.body;
  if (c.req.method === 'GET' || !body) return;
  const limit = limitFor(c.req.path);
  const reject = () => requireEmpty ? jsonRequired(c) : c.json({ error: '送る内容が大きすぎます。小さくしてもう一度送ってください。' }, 413);
  if (Number(c.req.header('Content-Length')) > limit) return reject();
  const reader = body.getReader();
  let bytes = new Uint8Array(0);
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      // JSON 以外の DELETE は空のときだけ通す。
      if ((requireEmpty && value.byteLength > 0) || size + value.byteLength > limit) {
        void reader.cancel().catch(() => {});
        return reject();
      }
      if (size + value.byteLength > bytes.length) {
        const next = new Uint8Array(Math.min(limit, Math.max(bytes.length * 2, size + value.byteLength)));
        next.set(bytes);
        bytes = next;
      }
      bytes.set(value, size);
      size += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  // formData() にも元の Content-Type が必要。
  c.req.raw = new Request(c.req.url, {
    method: c.req.method, headers: c.req.raw.headers, body: bytes.subarray(0, size),
  });
}
