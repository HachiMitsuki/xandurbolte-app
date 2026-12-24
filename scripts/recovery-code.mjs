// 手元でだけ動かす。本人に渡すコードと、D1 に入れる印は別々に出す。
import { createRecoveryCode, hashRecoveryCode, normalizeRecoveryCode } from '../src/shared/recovery-code.ts';

const email = process.argv[2]?.trim().toLowerCase();
if (process.argv.length !== 3 || !email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
  console.error('使い方: node scripts/recovery-code.mjs 登録してあるメールアドレス');
  process.exit(1);
}

const code = createRecoveryCode();
const hash = await hashRecoveryCode(normalizeRecoveryCode(code));
const now = new Date(), expires = new Date(now.getTime() + 24 * 3600_000);
console.log('本人に渡す復旧コード（この 1 回だけ表示）');
console.log(code);
console.log('D1 で実行する SQL');
console.log(`INSERT INTO password_recovery_codes (user_id, kind, code_hash, created_at, expires_at)
SELECT id, 'owner', '${hash}', '${now.toISOString()}', '${expires.toISOString()}' FROM users WHERE email = '${email.replaceAll("'", "''")}'
ON CONFLICT(user_id, kind) DO UPDATE SET code_hash = excluded.code_hash, created_at = excluded.created_at, expires_at = excluded.expires_at;`);
console.log('必ず登録してあるメールアドレスあてに送ってください。別の宛先・Issues・チャットには書かないでください。');
console.log('作ってから 24 時間で切れ、1 回だけ使えます。');
console.log('変わった行が 0 なら、そのメールの登録はありません。');
