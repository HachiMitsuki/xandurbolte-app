export const PASSWORD_ITERATIONS = 100_000;
const encoder = new TextEncoder();

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function fromHex(hex: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(hex.match(/.{2}/g) ?? [], (pair) => Number.parseInt(pair, 16));
}

export interface PasswordHash {
  hash: string;
  salt: string;
  iterations: number;
}

async function derive(password: string, salt: Uint8Array<ArrayBuffer>, iterations: number) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256,
  ));
}

export async function hashPassword(password: string): Promise<PasswordHash> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return { hash: toHex(await derive(password, salt, PASSWORD_ITERATIONS)), salt: toHex(salt), iterations: PASSWORD_ITERATIONS };
}

export async function verifyPassword(password: string, stored: PasswordHash): Promise<boolean> {
  if (!/^[a-f0-9]{64}$/.test(stored.hash) || !/^[a-f0-9]{32}$/.test(stored.salt)
    || stored.iterations !== PASSWORD_ITERATIONS) return false;
  const actual = await derive(password, fromHex(stored.salt), stored.iterations);
  const expected = fromHex(stored.hash);
  // 固定長32バイトを最後まで比較し、相違の位置で早期終了しない。
  let difference = 0;
  for (let i = 0; i < 32; i++) difference |= actual[i]! ^ expected[i]!;
  return difference === 0;
}
