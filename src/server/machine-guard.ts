import { isObject } from './goal-validation';
import type { MachineRecord } from './stores/types';

/**
 * 「署名と照合の設定を、本人の確認なしに変えさせない」パソコンの印（docs/in-app-setup.md §3）。
 * パソコンの中の設定は、同じ利用者のプログラム（依頼で動いた AI を含む）が全部消せる。消されたことに受け取り役が
 * 気づけるよう、公開鍵を 1 つここに覚えておき、依頼と一緒に返す。受け取り役は、これを「厳しくする向き」にだけ使う。
 * パソコンの鍵（xbm_）は同じパソコンの AI も読めるので、覚えるときも消すときも、本人が Windows Hello で署名した文が要る。
 */
/** 2048 ビットの RSA の n（e はいつも AQAB）。署名も同じ長さ。 */
const block = /^[A-Za-z0-9_-]{342}$/;
/** 署名した時刻のずれ。前に取っておいた署名では変えられないようにする。 */
const freshMinutes = 10;
const holding = ['protect', 'vouch-on', 'vouch-off'];

const bytes = (text: string) => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
async function verified(modulus: string, signature: string, payload: string): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey('jwk', { kty: 'RSA', n: modulus, e: 'AQAB', alg: 'RS256', ext: true },
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    return await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, bytes(signature), new TextEncoder().encode(payload));
  } catch { return false; }
}

/** 受け取り役が送る、本人の署名つきの文。keep＝この鍵を覚える・release＝覚えた鍵を消す・clock＝時刻が合わない・null＝確かめられない。 */
export async function readGuard(machine: MachineRecord, data: unknown, now: Date): Promise<{ action: 'keep' | 'release'; key: string; at: string } | 'clock' | null> {
  if (!isObject(data) || typeof data.payload !== 'string' || data.payload.length > 20_000
    || typeof data.signature !== 'string' || !block.test(data.signature) || typeof data.key !== 'string' || !block.test(data.key)) return null;
  let body: unknown;
  try { body = JSON.parse(data.payload); } catch { return null; }
  if (!isObject(body) || body.v !== 1 || body.kind !== 'owner' || typeof body.op !== 'string'
    || body.machine_id !== machine.id || body.account_id !== machine.user_id
    || typeof body.at !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(body.at)) return null;
  const action = body.op === 'unprotect' ? 'release' : holding.includes(body.op) ? 'keep' : null;
  if (!action || !await verified(data.key, data.signature, data.payload)) return null;
  if (action === 'release' && machine.guard_key && data.key !== machine.guard_key) return null; // 消せるのは覚えた鍵だけ
  if (!(Math.abs(Date.parse(body.at) - now.getTime()) <= freshMinutes * 60_000)) return 'clock';
  // 付けた・消した時刻より前の署名では、もう 1 度は変えられない（控えた署名の使い回し）。
  if ((action === 'release' || !machine.guard_key) && body.at <= (machine.guard_at ?? '')) return 'clock';
  return { action, key: data.key, at: body.at };
}
